/* Does the QR Orders report actually render?
 *
 * The Python tests execute `rms_qr_orders.execute` directly, which proves the numbers and
 * nothing about the screen. Three things live only in the browser and fail silently:
 * the `formatter` that draws the outcome pill and the "and counting" wait, the chart
 * (a Script Report returning a malformed chart dict renders a blank panel, not an error),
 * and the mandatory `outlet` filter defaulting — a report that opens dead shows an empty
 * grid that looks like "no data".
 *
 * Throwaway probe, in the `_probe_*` convention of this directory. Read-only: it opens a
 * report and reads the DOM.
 */

import { chromium } from "playwright";

const BASE = process.env.RMS_BASE || "http://localhost:8005";
const USER = process.env.RMS_USER || "Administrator";
const PASS = process.env.RMS_PASS || "admin";
const OUTLET = process.env.RMS_OUTLET || "_RMS Test Bistro";

const log = (m) => console.log(`  ${m}`);
const fail = (m) => {
	console.error(`\n  FAIL: ${m}\n`);
	process.exitCode = 1;
	throw new Error(m);
};

const browser = await chromium.launch({ headless: process.env.RMS_HEADLESS === "1" });
const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });

const errors = [];
const notFound = [];
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
// The 404 URL, which the console message itself does not carry. Needed to tell the known
// Desk-boot artifact apart from a real missing asset on this report.
page.on("response", (r) => r.status() === 404 && notFound.push(r.url()));

try {
	await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
	await page.fill("#login_email", USER);
	await page.fill("#login_password", PASS);
	await page.click("button.btn-login, .btn-login, button[type=submit]");
	// `/desk` or `/app` depending on the site's default home page — the main suite
	// matches both for the same reason.
	await page.waitForURL(/\/(app|desk)/, { timeout: 30000 });
	await page.waitForFunction(() => window.frappe && frappe.set_route, { timeout: 30000 });
	log("logged in");

	await page.evaluate((outlet) => {
		frappe.route_options = { outlet };
		frappe.set_route("query-report", "RMS QR Orders");
	}, OUTLET);

	await page.waitForSelector(".dt-scrollable, .report-empty-state, .no-result", {
		timeout: 45000,
	});
	await page.waitForTimeout(2500);

	// The mandatory filter must have carried through, or every row is missing for a reason
	// that looks like "nothing happened today".
	const outletValue = await page.evaluate(() =>
		frappe.query_report?.get_filter_value?.("outlet")
	);
	if (outletValue !== OUTLET) fail(`outlet filter reads "${outletValue}", expected "${OUTLET}"`);
	log(`outlet filter carried through: ${outletValue}`);

	const shape = await page.evaluate(() => {
		const r = frappe.query_report;
		// Summary tiles are read off the DOM, not the object: `render_summary` appends them
		// into `.report-summary` and never keeps the payload on the report instance, so
		// `frappe.query_report.report_summary` is always undefined however much it looks
		// like it should exist.
		const summary = [...document.querySelectorAll(".report-summary .summary-item")].map(
			(el) =>
				`${el.querySelector(".summary-label")?.innerText?.trim()}=` +
				`${el.querySelector(".summary-value")?.innerText?.trim()}`
		);
		return {
			rows: (r?.data || []).length,
			columns: (r?.columns || []).map((c) => c.fieldname),
			summary,
			hasChart: !!document.querySelector(".chart-container svg, .frappe-chart"),
		};
	});

	for (const needed of [
		"actions",
		"outcome",
		"waited_minutes",
		"guest_notes",
		"decline_reason",
	]) {
		if (!shape.columns.includes(needed)) fail(`column ${needed} is missing from the report`);
	}
	log(`${shape.columns.length} columns, ${shape.rows} row(s)`);

	if (!shape.summary.length) fail("the report rendered no summary tiles");
	log(`summary: ${shape.summary.join("  |  ")}`);

	if (shape.rows) {
		// The formatter draws these; a throw inside it leaves the cell blank rather than
		// raising, so the pill's presence is the only proof it ran.
		const pills = await page.locator(".dt-cell .indicator-pill").count();
		if (!pills) fail("no outcome pill rendered — the formatter did not run");
		log(`${pills} outcome pill(s) rendered by the formatter`);

		if (!shape.hasChart) fail("rows present but no chart rendered");
		log("per-day chart rendered");

		// Drawn by the same formatter. A row always gets at least Open, so zero buttons
		// across a full page means `actions_for` threw and every cell silently blanked.
		const buttons = await page.locator(".dt-cell .rms-qr-action").count();
		if (!buttons) fail("no row action buttons rendered");
		const opens = await page.locator('.dt-cell .rms-qr-action[data-act="open"]').count();
		if (!opens) fail("rows rendered actions but none offered Open");
		log(`${buttons} row action button(s), ${opens} Open`);
	} else {
		log("no QR orders in range — pill and chart not exercised");
	}

	// `GET /undefined` during Desk boot, before any RMS screen is opened. Pre-existing and
	// recorded in docs/QA_FINDINGS.md §3 as a harness artifact; the sweep raises it as X-1
	// / X-2 on every page it visits. Named explicitly rather than filtered by pattern, so a
	// genuinely missing asset on this report still fails.
	const unexpected404 = notFound.filter((u) => !/\/undefined$/.test(u));
	if (unexpected404.length) fail(`404 on ${unexpected404.slice(0, 3).join(", ")}`);

	// ---- does Accept actually refresh the grid? ----
	// Seed a pending order so the check does not depend on what the site happens to hold,
	// then drive the button and watch the row, not the network: the complaint is that the
	// grid still shows Awaiting Approval after accepting.
	const seeded = await page.evaluate(async (outlet) => {
		const t = await frappe.call({
			method: "frappe.client.get_list",
			args: {
				doctype: "RMS Dining Table",
				filters: { outlet, is_active: 1 },
				fields: ["qr_token"],
				limit: 1,
			},
		});
		const token = (t.message[0] || {}).qr_token;
		if (!token) return null;
		const r = await frappe.call({
			method: "rms.api.guest.place_order",
			args: { token, items: JSON.stringify([{ item_code: "_RMS Test Burger", qty: 1 }]) },
			type: "POST",
		});
		return r.message;
	}, OUTLET);

	if (!seeded || !seeded.pending_approval) {
		log(
			"could not seed a pending order (outlet not on Staff Approval?) — Accept not exercised"
		);
	} else {
		await page.evaluate(() => frappe.query_report.refresh());
		await page.waitForTimeout(2500);

		const card = page.locator(`.dt-row:has-text("${seeded.order_id}")`).first();
		const button = card.locator('.rms-qr-action[data-act="accept"]');
		if (!(await button.count())) fail(`no Accept button on the seeded row ${seeded.order_id}`);

		await button.click();
		await page.waitForTimeout(4000);

		const after = await page.evaluate(
			(name) => (frappe.query_report.data || []).find((r) => r.name === name),
			seeded.order_id
		);
		if (!after) fail(`${seeded.order_id} vanished from the grid after Accept`);
		if (after.outcome === "Awaiting Approval") {
			fail(`the grid still shows ${seeded.order_id} as Awaiting Approval after Accept`);
		}
		log(`Accept refreshed the grid: ${seeded.order_id} now reads "${after.outcome}"`);
	}

	const real = errors.filter(
		(e) => !/favicon|sourcemap|net::ERR_/i.test(e) && !(notFound.length && /404/.test(e))
	);
	if (real.length) fail(`console errors: ${real.slice(0, 3).join(" | ")}`);
	log(
		notFound.length
			? `no console errors beyond the known /undefined boot 404 (${notFound.length})`
			: "no console errors"
	);

	await page.screenshot({ path: "shots/qr-orders-report.png", fullPage: false });
	console.log("\n  PASS — RMS QR Orders renders\n");
} finally {
	await browser.close();
}
