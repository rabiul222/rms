/** Covers moved off the order panel into the table picker, and the payment method
 *  moved off the order panel into the payment dialog. Prove both ends of each move:
 *  gone from the panel, present and working where it now lives. */
import { chromium } from "playwright";

const BASE = process.env.RMS_BASE || "http://localhost:8005";
const OUTLET = process.env.RMS_OUTLET || "_RMS Test Bistro";

const browser = await chromium.launch({ channel: "chrome", headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();

const errors = [];
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
page.on("response", (r) => r.status() >= 400 && errors.push(`${r.status()}: ${r.url()}`));

await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
await page.fill("#login_email", "Administrator");
await page.fill("#login_password", "admin");
await page.click("button.btn-login, .btn-login, button[type=submit]");
await page.waitForURL(/\/(app|desk)/, { timeout: 30000 });

await page.goto(`${BASE}/desk/rms-pos`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".rms-pos-shell", { timeout: 90000 });
console.log("react root   :", await page.locator(".rms-pos-react").count(), "(must be 1)");

await page.locator('select[data-fieldname="outlet"]').selectOption(OUTLET);
await page.waitForSelector(".rms-item-card", { timeout: 30000 });
await page.waitForTimeout(1200);

// ---- the panel is now clear of both ----
const panel = page.locator(".rms-pos-right");
console.log("panel tenders:", await panel.locator(".rms-tender").count(), "(must be 0)");
console.log(
	"panel guests :",
	(await panel.getByText("Guests", { exact: true }).count()) +
		(await panel.getByText("Covers", { exact: true }).count()),
	"(must be 0)"
);
await page.screenshot({ path: "shots/pay-01-panel.png" });

// ---- the head count now lives in the table picker, labelled "Guests" ----
await page.locator(".rms-pick-table").click();
await page.waitForSelector(".rms-picker-covers", { timeout: 15000 });
console.log(
	"picker label :",
	(await page.locator(".rms-picker-covers span").first().innerText()).trim()
);
console.log("picker guests:", (await page.locator(".rms-cover-count").innerText()).trim());
await page.locator('.rms-cover-step[data-delta="1"]').click();
await page.locator('.rms-cover-step[data-delta="1"]').click();
console.log("after +2     :", (await page.locator(".rms-cover-count").innerText()).trim());
await page.screenshot({ path: "shots/pay-02-picker.png" });
console.log(
	"tables       :",
	await page.locator(".rms-picker-table").count(),
	"total,",
	await page.locator(".rms-picker-table:not([disabled])").count(),
	"free"
);
const free = page.locator(".rms-picker-table:not([disabled])").first();
if (await free.count()) {
	await free.click();
} else {
	// Every table is occupied from an earlier run; the picker is not what we are
	// testing past this point, so take the order to the till without one.
	await page.keyboard.press("Escape");
	await page.locator('.rms-order-type[data-type="Takeaway"]').click();
}
await page.waitForTimeout(500);

// ---- and the payment method lives in the payment dialog ----
await page.locator(".rms-item-card").first().click();
await page.locator(".rms-item-card").nth(3).click();
await page.waitForTimeout(600);
console.log("cart lines   :", await page.locator(".rms-cart-line").count());
console.log(
	"totals       :",
	(await page.locator(".rms-cart-totals").innerText()).replace(/\n/g, " · ")
);
await page.locator(".rms-pos-right").screenshot({ path: "shots/pay-06-totals.png" });

await page.locator(".rms-pay").click();
await page.waitForSelector(".rms-pay-dialog .rms-tender", { timeout: 15000 });
// The modal fades in; shooting it too early photographs a half-transparent dialog.
await page.waitForTimeout(900);
const tiles = page.locator(".rms-pay-dialog .rms-tender");
const names = await tiles.allInnerTexts();
console.log("dialog tiles :", names.map((n) => n.trim()).join(" | "));
const active_first = await page.locator(".rms-pay-dialog .rms-tender.is-active").allInnerTexts();
console.log(
	"pre-selected :",
	active_first.map((n) => n.trim()).join(" | "),
	"(must be exactly 1)"
);
await page.screenshot({ path: "shots/pay-03-dialog.png" });

const amounts = () =>
	page
		.locator(".rms-pay-dialog input[data-fieldtype='Currency']")
		.evaluateAll((els) => els.map((e) => e.value).join(" / "));
const change_row = async () =>
	(await page.locator(".rms-change-row").innerText()).replace(/\s+/g, " ");

console.log("amounts      :", await amounts(), `(${names.map((n) => n.trim()).join(" / ")})`);

// Tap the second tender on an untouched dialog: the whole bill must MOVE there, not
// land as zero because the prefilled default already covers it.
if (names.length > 1) {
	const second = names[1].trim();
	await page.locator(`.rms-pay-dialog .rms-tender[data-mode="${second}"]`).click();
	await page.waitForTimeout(600);
	console.log(
		"after tap 2nd:",
		(await page.locator(".rms-pay-dialog .rms-tender.is-active").innerText()).trim(),
		"| amounts:",
		await amounts(),
		"|",
		await change_row()
	);
	await page.screenshot({ path: "shots/pay-04-second-tender.png" });
}

// The keypad must type into the tile that was tapped, not the original default.
await page.locator('.rms-pay-dialog .rms-key[data-key="1"]').click();
await page.locator('.rms-pay-dialog .rms-key[data-key="0"]').click();
await page.locator('.rms-pay-dialog .rms-key[data-key="0"]').click();
await page.waitForTimeout(500);
console.log("keypad 100   :", await amounts(), "|", await change_row());

// Now the dialog is touched, so tapping back to the first tender should take only the
// REMAINDER — that is the split-payment path.
if (names.length > 1) {
	await page.locator(`.rms-pay-dialog .rms-tender[data-mode="${names[0].trim()}"]`).click();
	await page.waitForTimeout(600);
	console.log("split to 1st :", await amounts(), "|", await change_row());
	await page.screenshot({ path: "shots/pay-05-split.png" });
}

console.log("errors       :", errors.length ? `\n  - ${errors.join("\n  - ")}` : "(none)");
await browser.close();
