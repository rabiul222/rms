/**
 * Verification probe for qa_sweep findings that could be probe artifacts.
 *
 * A finding filed without this step is a guess. Three things the sweep flagged that
 * needed confirming against the app's own state rather than against the DOM:
 *
 *   1. order-type buttons reported as "did nothing"  — could be a class-toggle the
 *      innerHTML-length detector could not see, or an already-active button.
 *   2. every report throwing "Filter missing" with 0 rows — is the report broken, or
 *      just refusing to run until its mandatory `outlet` filter is supplied?
 *   3. the guest QR route "refusing cleanly" with a body reading "Home" — a refusal,
 *      or the public website homepage rendered in place of one?
 */
import { chromium } from "playwright";

const BASE = process.env.RMS_BASE || "http://localhost:8005";
const USER = process.env.RMS_USER || "Administrator";
const PASS = process.env.RMS_PASS || "admin";
const OUTLET = process.env.RMS_OUTLET || "Shadhona Gulshan";

const REPORTS = [
	"RMS Daily Sales Summary",
	"RMS Menu Engineering",
	"RMS Stock Variance",
	"RMS Void and Discount Audit",
	"RMS Active Orders",
	"RMS Reorder Suggestions",
];

const browser = await chromium.launch({ headless: !!process.env.RMS_HEADLESS, channel: "chrome" });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
let errors = [];
page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
await page.fill("#login_email", USER);
await page.fill("#login_password", PASS);
await page.click(".btn-login, button[type=submit]");
// Frappe lands on /desk and then routes to /app — match both, as pos_flow.mjs does.
await page.waitForURL(/\/(app|desk)/, { timeout: 40000 });

// ------------------------------------------------- 1. order-type buttons ---
console.log("\n=== 1. POS order-type buttons ====================================");
await page.goto(`${BASE}/app/rms-pos`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".rms-pos-react", { timeout: 60000 });
await page.waitForTimeout(3000);

const state = () =>
	page.evaluate(() => {
		const w = window.cur_page && cur_page.page;
		const c = w && w.rms_pos;
		return c ? { order_type: c.order_type, outlet: c.outlet } : null;
	});

console.log("  controller:", JSON.stringify(await state()));
for (const label of ["Takeaway", "Delivery", "Counter", "Dine-In"]) {
	const btn = page.locator(`button:has-text("${label}")`).first();
	if ((await btn.count()) === 0) {
		console.log(`  ${label.padEnd(9)} no such button`);
		continue;
	}
	const beforeCls = await btn.getAttribute("class");
	const beforeState = await state();
	await btn.click().catch(() => {});
	await page.waitForTimeout(800);
	const afterCls = await btn.getAttribute("class");
	const afterState = await state();
	const clsChanged = beforeCls !== afterCls;
	const stChanged = JSON.stringify(beforeState) !== JSON.stringify(afterState);
	console.log(
		`  ${label.padEnd(9)} class:${clsChanged ? "CHANGED" : "same   "}  ` +
			`order_type ${beforeState?.order_type} -> ${afterState?.order_type}  ` +
			`${clsChanged || stChanged ? "OK" : "*** NO EFFECT ***"}`
	);
	if (!clsChanged && !stChanged) console.log(`            class: ${beforeCls}`);
}

// -------------------------------------------------------- 2. reports ---
console.log("\n=== 2. Reports, with the mandatory outlet filter supplied ========");
console.log(`  outlet = ${OUTLET}\n`);
for (const rep of REPORTS) {
	errors = [];
	const url = `${BASE}/app/query-report/${encodeURIComponent(rep)}?outlet=${encodeURIComponent(
		OUTLET
	)}`;
	await page.goto(url, { waitUntil: "domcontentloaded" });
	await page.waitForTimeout(4000);

	// A Script Report runs server-side; 4s was not a verdict, it was an unfinished load.
	// Wait for the datatable OR a real empty state, then read.
	await page
		.waitForFunction(
			() =>
				document.querySelector(".dt-row") ||
				(document.querySelector(".msg-box, .no-result") &&
					!/Loading/i.test(document.querySelector(".msg-box, .no-result").innerText)),
			null,
			{ timeout: 45000 }
		)
		.catch(() => {});

	const rows = await page.locator(".dt-row").count();
	const cols = await page.locator(".dt-header .dt-cell").count();
	const msg = await page
		.locator(".msg-box, .no-result")
		.first()
		.innerText()
		.catch(() => "");
	const filterMissing = errors.some((e) => /Filter missing/i.test(e));
	const other = errors.filter((e) => !/Filter missing|socket|realtime|favicon/i.test(e));

	const verdict = rows > 0 ? "ROWS" : msg ? "EMPTY-STATE" : "BLANK";
	console.log(
		`  ${rep.padEnd(30)} ${String(rows).padStart(4)} rows  ${String(cols).padStart(
			3
		)} cols  ` + `${verdict.padEnd(12)} ${filterMissing ? "STILL 'Filter missing'" : ""}`
	);
	if (other.length)
		console.log(`      other errors: ${other.slice(0, 2).join(" | ").slice(0, 180)}`);
	if (msg) console.log(`      message: ${msg.replace(/\s+/g, " ").slice(0, 100)}`);
}

// ---------------------------------------------------- 3. guest QR route ---
console.log("\n=== 3. Guest QR route, logged out ================================");
const anon = await browser.newContext({ viewport: { width: 390, height: 844 } });
const gp = await anon.newPage();
for (const [name, qs] of [
	// The param is `t`, not `token` — rms/www/table.html reads
	// `new URLSearchParams(location.search).get("t")`. Getting this wrong makes every
	// case look like the missing-code refusal and hides whether the route works at all.
	["no token       ", ""],
	["empty token    ", "?t="],
	["bogus token    ", "?t=deadbeef-not-real"],
	["sqli-ish token ", "?t=' OR 1=1--"],
]) {
	const resp = await gp
		.goto(`${BASE}/table${qs}`, { waitUntil: "domcontentloaded" })
		.catch(() => null);
	await gp.waitForTimeout(900);
	const body = (
		await gp
			.locator("body")
			.innerText()
			.catch(() => "")
	)
		.replace(/\s+/g, " ")
		.trim();
	const leak = /Traceback|<class '|frappe\.exceptions|MySQL|SQL syntax/i.test(body);
	console.log(
		`  ${name} HTTP ${resp ? resp.status() : "?"}  url=${gp.url().replace(BASE, "")}\n` +
			`                  body: ${body.slice(0, 110)}${
				leak ? "   *** TRACEBACK LEAK ***" : ""
			}`
	);
}
await anon.close();

// A real token, to prove the route works at all when given one.
console.log("\n  --- with a real token ---");
const token = await page.evaluate(async () => {
	const r = await frappe.call({
		method: "frappe.client.get_list",
		args: {
			doctype: "RMS Dining Table",
			filters: { qr_token: ["is", "set"] },
			fields: ["name", "qr_token"],
			limit_page_length: 1,
		},
	});
	return r.message && r.message[0];
});
if (!token) {
	console.log("  no dining table carries a qr_token — cannot test the happy path");
} else {
	const anon2 = await browser.newContext({ viewport: { width: 390, height: 844 } });
	const gp2 = await anon2.newPage();
	const r = await gp2.goto(`${BASE}/table?t=${token.qr_token}`, {
		waitUntil: "domcontentloaded",
	});
	// The shell renders immediately and fetches the menu after; wait for the fetch.
	await gp2.waitForTimeout(4000);
	const body = (
		await gp2
			.locator("body")
			.innerText()
			.catch(() => "")
	)
		.replace(/\s+/g, " ")
		.trim();
	console.log(`  table ${token.name}  HTTP ${r.status()}  body: ${body.slice(0, 200)}`);
	await gp2.screenshot({ path: "shots/qa/guest_valid_token.png" }).catch(() => {});
	await anon2.close();
}

await browser.close();
