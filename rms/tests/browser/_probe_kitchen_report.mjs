/** Does the RMS Kitchen Display report render its row buttons, and do they move a ticket?
 *
 * A Python test can prove the rows, the `next_status` flag and the transition guard. It
 * cannot prove that frappe-datatable renders the formatter's HTML rather than escaping it,
 * that the buttons fit the cell, or that a click survives the datatable's own handlers —
 * which is the whole point of a report you act on.
 *
 * Sibling of _probe_report.mjs, which does the same for RMS Active Orders.
 */
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";

const BASE = process.env.RMS_BASE || "http://localhost:8005";
const USER = process.env.RMS_USER || "Administrator";
const PASS = process.env.RMS_PASS || "admin";
const OUTLET = process.env.RMS_OUTLET || "_RMS Test Bistro";

mkdirSync("shots", { recursive: true });

const browser = await chromium.launch({ headless: process.env.RMS_HEADLESS !== "0" });
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });

page.on("console", (m) => {
	if (m.type() === "error" && !/404|favicon|socket\.io/i.test(m.text())) {
		console.log("  CONSOLE ERROR:", m.text().slice(0, 400));
	}
});
page.on("pageerror", (e) => console.log("  PAGE ERROR:", String(e).slice(0, 300)));

await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
await page.fill("#login_email", USER);
await page.fill("#login_password", PASS);
await page.click("button.btn-login");
await page.waitForURL(/\/(app|desk)/, { timeout: 30000 });

// Guarantee at least one Queued ticket, so the Start button must appear.
await page.goto(`${BASE}/desk/rms-pos`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".rms-item-card", { timeout: 30000 });
const seeded = await page.evaluate(async (outlet) => {
	let init = await frappe.call({ method: "rms.api.pos.get_pos_init_data", args: { outlet } });
	let shift = init.message.active_shift && init.message.active_shift.name;
	if (!shift) {
		const opened = await frappe.call({
			method: "rms.api.shift.open_shift",
			args: { outlet, opening_float_cash: 1000 },
		});
		shift = opened.message.shift;
		init = await frappe.call({ method: "rms.api.pos.get_pos_init_data", args: { outlet } });
	}
	const item = init.message.items[0];
	const r = await frappe.call({
		method: "rms.api.pos.submit_pos_order",
		args: {
			order_payload: JSON.stringify({
				outlet,
				order_type: "Counter",
				shift_session: shift,
				items: [
					{
						item_code: item.item_code,
						qty: 2,
						rate: item.rate || 100,
						special_instructions: "No sesame — allergy",
					},
				],
			}),
		},
	});
	return r.message.order_id;
}, OUTLET);
console.log("  seeded order:", seeded);

await page.goto(`${BASE}/desk/query-report/RMS Kitchen Display`, {
	waitUntil: "domcontentloaded",
});
await page.waitForSelector(".page-form", { timeout: 30000 });

// The report should have filled the outlet itself (rms.reports.ensure_outlet). Set it
// anyway so the probe does not depend on which outlet resolves first on this site.
await page.evaluate(async (outlet) => {
	const report = frappe.query_report;
	await report.get_filter("outlet").set_value(outlet);
	await report.refresh();
}, OUTLET);

await page.waitForSelector(".dt-row", { timeout: 30000 });
await page.waitForTimeout(1500);

const buttons = await page.$$eval(".rms-row-actions .rms-row-action", (els) =>
	els.slice(0, 12).map((e) => ({
		label: e.textContent.trim(),
		act: e.dataset.act,
		next: e.dataset.next,
		width: Math.round(e.getBoundingClientRect().width),
		height: Math.round(e.getBoundingClientRect().height),
	}))
);
console.log("  buttons rendered:", buttons.length ? JSON.stringify(buttons.slice(0, 6)) : "NONE");
if (!buttons.length) console.log("  FAIL: the formatter's HTML did not reach the DOM");
if (buttons.some((b) => b.height < 18)) console.log("  FAIL: buttons are clipped by the cell");

// `.dt-row` matches the header row too, and its cells carry the column *labels* — a
// probe that reads those proves nothing and reports it as a pass. Body rows only.
const BODY = ".dt-scrollable .dt-row";

// `dt-cell--col-N` counts the datatable's own row-index column as 0, so every RMS column
// sits one to the right of its index in `_columns()`.
const col = (n) => `${BODY} .dt-cell--col-${n + 1} .dt-cell__content`;

// The station cell must read "Kitchen", not the `<outlet> - Kitchen` docname truncated.
const station = await page.$eval(col(3), (e) => e.textContent.trim());
console.log("  station cell:", JSON.stringify(station));
if (station.includes(" - ")) console.log("  FAIL: station is showing the full docname");

// The free-text columns must arrive as text, not markup.
for (const [name, index] of [
	["item summary", 7],
	["notes", 8],
]) {
	const cell = await page.$eval(col(index), (e) => ({
		html: e.innerHTML.trim().slice(0, 140),
		text: e.textContent.trim().slice(0, 140),
	}));
	console.log(`  ${name}:`, JSON.stringify(cell.text));
	if (name === "item summary" && /<[a-z]/i.test(cell.html)) {
		console.log(`  FAIL: ${name} reached the DOM as markup`);
	}
	if (name === "notes" && cell.text && !cell.html.includes("rms-note-pill")) {
		console.log("  FAIL: note pill did not render");
	}
}

// Status must be a pill, not raw HTML text.
const statusHtml = await page.$eval(col(2), (e) => e.innerHTML.trim());
console.log("  status cell:", statusHtml.slice(0, 160));
if (!statusHtml.includes("rms-kds-status")) console.log("  FAIL: status pill did not render");

const ageHtml = await page.$eval(col(11), (e) => e.innerHTML.trim());
console.log("  age cell:", ageHtml.slice(0, 160));
if (!ageHtml.includes("rms-age-pill")) console.log("  FAIL: age pill did not render");

await page.screenshot({ path: "shots/kitchen_report.png", fullPage: false });

// Does a click actually move the ticket? Find a Start button and press it.
const start = await page.$('.rms-row-action[data-act="advance"][data-next="Preparing"]');
if (!start) {
	console.log("  no Queued ticket on screen to advance — skipping the click test");
} else {
	const ticket = await start.getAttribute("data-ticket");
	await start.click();
	await page.waitForTimeout(3000);
	const status = await page.evaluate(
		(t) => frappe.db.get_value("RMS KDS Ticket", t, "status").then((r) => r.message.status),
		ticket
	);
	console.log(`  clicked Start on ${ticket} → server status is now: ${status}`);
	if (status !== "Preparing") console.log("  FAIL: the click did not reach rms.api.kds");
}

// The sidebar must carry the report, which is how anyone finds it.
await page.goto(`${BASE}/desk/rms`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(3000);
const inSidebar = await page.evaluate(() =>
	[...document.querySelectorAll(".sidebar-item-container, .standard-sidebar-item, a")]
		.map((e) => e.textContent.trim())
		.some((t) => t === "RMS Kitchen Display")
);
console.log("  in workspace sidebar:", inSidebar);
if (!inSidebar) console.log("  FAIL: not reachable from the sidebar");

await page.screenshot({ path: "shots/kitchen_report_sidebar.png", fullPage: false });
await browser.close();
