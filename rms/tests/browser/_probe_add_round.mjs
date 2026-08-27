/** Add a second round to an order already with the kitchen, through the UI.
 *
 * Proves the parts Python cannot: that the add banner and the read-only "already sent"
 * block render, that Send Round fires exactly one new ticket, and that Pay Bill afterwards
 * settles the whole thing.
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
		console.log("  CONSOLE ERROR:", m.text().slice(0, 500));
	}
});
page.on("pageerror", (e) => console.log("  PAGE ERROR:", String(e).slice(0, 300)));

const die = async (msg) => {
	console.log(`\n  FAIL: ${msg}\n`);
	await page.screenshot({ path: "shots/add-round-fail.png" });
	await browser.close();
	process.exit(1);
};

await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
await page.fill("#login_email", USER);
await page.fill("#login_password", PASS);
await page.click("button.btn-login");
await page.waitForURL(/\/(app|desk)/, { timeout: 30000 });

await page.goto(`${BASE}/desk/rms-pos`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".rms-item-card", { timeout: 30000 });

const ticketsFor = (order) =>
	page.evaluate(async (name) => {
		const r = await frappe.call({
			method: "frappe.client.get_count",
			args: { doctype: "RMS KDS Ticket", filters: { order: name } },
		});
		return r.message;
	}, order);

// A fired, unpaid order to extend.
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
				items: [{ item_code: item.item_code, qty: 1, rate: item.rate || 100 }],
			}),
		},
	});
	return r.message;
}, OUTLET);
console.log(`  fired order ${made.order_id}, total ${made.grand_total}`);

const before = await ticketsFor(made.order_id);
console.log("  tickets before:", before);

// Enter add mode the way the board does.
await page.evaluate((order) => {
	frappe.route_options = { add_to_order: order };
	cur_page.page.rms_pos.consume_route_options();
}, made.order_id);
await page.waitForTimeout(3000);

if ((await page.locator(".rms-adding-banner").count()) === 0) {
	await die("the adding banner never rendered");
}
const banner = (await page.locator(".rms-adding-banner").innerText()).replace(/\s+/g, " ").trim();
console.log("  banner:", banner);

const sent = await page.locator(".rms-sent-lines").count();
if (sent === 0) await die("the already-sent block never rendered");
console.log(
	"  already sent:",
	(await page.locator(".rms-sent-lines").innerText()).replace(/\s+/g, " ").trim()
);

// Add a round.
await page.locator(".rms-item-card").nth(1).click();
await page.waitForTimeout(800);
await page.screenshot({ path: "shots/add-round-mode.png" });

const sendLabel = await page.locator(".rms-send-kitchen").innerText();
console.log("  send button reads:", sendLabel.trim());

await page.locator(".rms-send-kitchen").click();
await page.waitForTimeout(4000);

const after = await ticketsFor(made.order_id);
console.log("  tickets after:", after);
if (after !== before + 1) await die(`expected one new ticket, got ${after - before}`);

const totals = await page.evaluate(async (name) => {
	const r = await frappe.call({
		method: "rms.api.pos.get_order_for_payment",
		args: { order: name },
	});
	return { total: r.message.grand_total, lines: r.message.items.length };
}, made.order_id);
console.log("  bill now:", JSON.stringify(totals));
if (totals.lines !== 2) await die(`expected 2 lines on the bill, saw ${totals.lines}`);
if (totals.total <= made.grand_total) await die("the bill total did not rise");

// Pay the extended bill from add mode.
await page.locator(".rms-pay").click();
await page.waitForTimeout(3000);
const titles = await page.locator(".modal.show .modal-title").allInnerTexts();
console.log("  after Pay Bill:", JSON.stringify(titles));
if (!titles.join(" ").includes("Payment")) await die("Pay Bill did not open the payment dialog");

await page.locator(".modal.show .btn-modal-primary", { hasText: "Take Payment" }).last().click();
await page.waitForTimeout(4000);
const paid = await page.locator(".modal.show .modal-title").allInnerTexts();
console.log("  settle result:", JSON.stringify(paid));
if (!paid.join(" ").includes("Paid")) await die("the extended bill did not settle");

console.log("\n  PASS — round added, fired once, and the extended bill settled\n");
await browser.close();
