/** Does the RMS Active Orders report actually render its row buttons, and do they fire?
 *
 * A Python test can prove the rows and the `can_settle` flag. It cannot prove that
 * frappe-datatable renders the formatter's HTML rather than escaping it, that the buttons
 * fit the cell, or that a click survives the datatable's own handlers — which is the whole
 * point of this report.
 */
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";

const BASE = process.env.RMS_BASE || "http://localhost:8005";
const USER = process.env.RMS_USER || "Administrator";
const PASS = process.env.RMS_PASS || "admin";
const OUTLET = process.env.RMS_OUTLET || "_RMS Test Bistro";

mkdirSync("shots", { recursive: true });

const browser = await chromium.launch({ headless: process.env.RMS_HEADLESS !== "0" });
const page = await browser.newPage();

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

// Guarantee at least one unpaid order, so the settle-only buttons must appear.
await page.goto(`${BASE}/desk/rms-pos`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".rms-item-card", { timeout: 30000 });
const made = await page.evaluate(async (outlet) => {
	const init = await frappe.call({ method: "rms.api.pos.get_pos_init_data", args: { outlet } });
	const item = init.message.items[0];
	const r = await frappe.call({
		method: "rms.api.pos.submit_pos_order",
		args: {
			order_payload: JSON.stringify({
				outlet,
				order_type: "Counter",
				shift_session: init.message.active_shift && init.message.active_shift.name,
				items: [{ item_code: item.item_code, qty: 2, rate: item.rate || 100 }],
			}),
		},
	});
	return r.message.order_id;
}, OUTLET);
console.log("  seeded unpaid order:", made);

await page.goto(`${BASE}/desk/query-report/RMS Active Orders`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".page-form", { timeout: 30000 });

// The outlet filter is mandatory; the report will not run until it is set.
await page.evaluate(async (outlet) => {
	const report = frappe.query_report;
	await report.get_filter("outlet").set_value(outlet);
	await report.refresh();
}, OUTLET);

await page.waitForSelector(".dt-scrollable .dt-row", { timeout: 30000 });
await page.waitForTimeout(1500);

const rows = await page.locator(".dt-scrollable .dt-row").count();
console.log("  rows rendered:", rows);

const buttons = await page.locator(".rms-row-action").count();
console.log("  row-action buttons rendered:", buttons);
if (buttons === 0) {
	console.log("  FAIL: the formatter's HTML did not survive the datatable");
	await page.screenshot({ path: "shots/report-no-buttons.png" });
	await browser.close();
	process.exit(1);
}

const labels = [...new Set(await page.locator(".rms-row-action").allInnerTexts())];
console.log("  distinct button labels:", JSON.stringify(labels));

const affordances = await page.evaluate(() => ({
	primaryActions: document.querySelectorAll(".rms-active-orders-report .rms-row-action--primary")
		.length,
	secondaryGroups: document.querySelectorAll(".rms-active-orders-report .rms-row-secondary")
		.length,
	statusPills: document.querySelectorAll(".rms-active-orders-report .rms-order-status").length,
	agePills: document.querySelectorAll(".rms-active-orders-report .rms-age-pill").length,
	duePills: document.querySelectorAll(".rms-active-orders-report .rms-money-pill--due").length,
}));
console.log("  visual affordances:", JSON.stringify(affordances));
if (
	!affordances.primaryActions ||
	!affordances.secondaryGroups ||
	!affordances.statusPills ||
	!affordances.agePills ||
	!affordances.duePills
) {
	console.log("  FAIL: report visual affordances did not render");
	await page.screenshot({ path: "shots/report-missing-affordances.png" });
	await browser.close();
	process.exit(1);
}

const heightCheck = await page.evaluate(() => {
	const clippedSummary = [
		...document.querySelectorAll(
			".rms-active-orders-report .report-summary .summary-label, .rms-active-orders-report .report-summary .summary-value"
		),
	]
		.filter((el) => el.scrollHeight > el.clientHeight + 1)
		.map((el) => ({
			text: (el.innerText || "").trim(),
			clientHeight: el.clientHeight,
			scrollHeight: el.scrollHeight,
		}));

	const filterRow = document.querySelector(".rms-active-orders-report .dt-row-filter");
	const firstBodyRow = document.querySelector(".rms-active-orders-report .dt-row-0");
	const filterBox = filterRow && filterRow.getBoundingClientRect();
	const bodyBox = firstBodyRow && firstBodyRow.getBoundingClientRect();
	const overflowingFilters = filterBox
		? [...document.querySelectorAll(".rms-active-orders-report .dt-row-filter .dt-filter")]
				.filter((el) => el.getBoundingClientRect().bottom > filterBox.bottom + 1)
				.map((el) => {
					const box = el.getBoundingClientRect();
					return {
						bottom: Math.round(box.bottom),
						filterBottom: Math.round(filterBox.bottom),
					};
				})
		: [];

	return {
		clippedSummary,
		overflowingFilters,
		filterBeforeBody: !!(filterBox && bodyBox && filterBox.bottom <= bodyBox.top + 1),
	};
});
console.log("  height check:", JSON.stringify(heightCheck));
if (
	heightCheck.clippedSummary.length ||
	heightCheck.overflowingFilters.length ||
	!heightCheck.filterBeforeBody
) {
	console.log("  FAIL: report summary/filter heights are clipping");
	await page.screenshot({ path: "shots/report-height-clipping.png" });
	await browser.close();
	process.exit(1);
}

// Buttons must be clickable, not clipped to a sliver by the datatable's row height.
const box = await page.locator(".rms-row-action").first().boundingBox();
console.log("  first button box:", JSON.stringify(box));
if (!box || box.height < 14) {
	console.log("  FAIL: buttons are clipped by the cell height");
	await page.screenshot({ path: "shots/report-clipped.png" });
	await browser.close();
	process.exit(1);
}

await page.screenshot({ path: "shots/report-active-orders.png", fullPage: false });

// The click has to survive the datatable's own cell handlers and reach the till.
const pay = page.locator(`.rms-row-action[data-act="pay"][data-order="${made}"]`).first();
if ((await pay.count()) === 0) {
	console.log("  FAIL: the seeded unpaid order has no Pay button");
	await browser.close();
	process.exit(1);
}
await pay.click();
await page.waitForSelector(".rms-item-card", { timeout: 30000 });
await page.waitForTimeout(2500);
const modal = await page.locator(".modal.show .modal-title").allInnerTexts();
console.log("  after Pay ->", page.url().split("/").pop(), JSON.stringify(modal));

if (!modal.join(" ").includes("Payment")) {
	console.log("  FAIL: Pay did not open the payment dialog on the till");
	await browser.close();
	process.exit(1);
}

console.log("\n  PASS — report renders its row actions and Pay reaches the till\n");
await browser.close();
