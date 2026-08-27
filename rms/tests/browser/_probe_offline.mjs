/** Repro of the step-21 stall: something around the offline sale leaves a modal
 *  open that intercepts the next click. Replays lines 459-480 of pos_flow.mjs and
 *  dumps every visible modal at each stage instead of clicking blind. */
import { chromium } from "playwright";

const BASE = process.env.RMS_BASE || "http://localhost:8005";
const OUTLET = process.env.RMS_OUTLET || "_RMS Test Bistro";

const browser = await chromium.launch({ channel: "chrome", headless: true });
const context = await browser.newContext({
	viewport: { width: 1440, height: 900 },
});
const page = await context.newPage();

const errors = [];
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));

async function modals(stage) {
	const texts = await page
		.locator(".modal.show")
		.allInnerTexts()
		.catch(() => []);
	console.log(`  [${stage}] visible modals: ${texts.length}`);
	texts.forEach((t) => console.log(`      --- ${t.replace(/\s+/g, " ").slice(0, 200)}`));
	const alerts = await page
		.locator(".desk-alert, .alert-message")
		.allInnerTexts()
		.catch(() => []);
	if (alerts.length)
		console.log(`      alerts: ${alerts.join(" | ").replace(/\s+/g, " ").slice(0, 200)}`);
}

await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
await page.fill("#login_email", "Administrator");
await page.fill("#login_password", "admin");
await page.click("button.btn-login, .btn-login, button[type=submit]");
await page.waitForURL(/\/(app|desk)/, { timeout: 30000 });
console.log("logged in");

await page.goto(`${BASE}/desk/rms-pos`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".rms-pos-shell", { timeout: 90000 });

const outletSelect = page.locator('select[data-fieldname="outlet"]');
if (await outletSelect.count()) {
	console.log("outlet was:", await outletSelect.inputValue());
	await outletSelect.selectOption(OUTLET);
	await page.waitForTimeout(1500);
}
await page.waitForSelector(".rms-item-card", { timeout: 30000 });
console.log("POS loaded,", await page.locator(".rms-item-card").count(), "items");
await modals("after load");

await page.locator(".rms-order-type", { hasText: "Counter" }).click();
await page.waitForTimeout(400);
await modals("after order type");

await context.setOffline(true);
await page.evaluate(() => window.dispatchEvent(new Event("offline")));
await page.waitForTimeout(400);
await modals("just offline");

await page.locator(".rms-item-card", { hasText: "Burger" }).first().click();
await page.waitForSelector(".rms-cart-line", { timeout: 5000 });
console.log("cart accepted the item");
await modals("after add to cart");

// Give whatever background call is failing time to surface its dialog.
await page.waitForTimeout(4000);
await modals("4s later");

const payEnabled = await page
	.locator(".rms-pay")
	.isEnabled()
	.catch(() => "n/a");
console.log("pay button enabled:", payEnabled);

await page.locator(".rms-pay").click({ timeout: 10000 });
await page.waitForTimeout(1500);
await modals("after .rms-pay");

const pay = page.locator(".modal.show", { hasText: "Payment" }).last();
await pay.waitFor({ state: "visible", timeout: 10000 });
await pay.locator(".btn-modal-primary", { hasText: "Take Payment" }).click({ timeout: 10000 });
await page.waitForTimeout(3000);
await modals("after Settle");

// Report the stacking order, which is what decides who receives the click.
const stack = await page.evaluate(() =>
	[...document.querySelectorAll(".modal")].map((m, i) => ({
		i,
		shown: m.classList.contains("show"),
		title: (m.querySelector(".modal-title") || {}).innerText || "",
		z: getComputedStyle(m).zIndex,
		display: getComputedStyle(m).display,
		pointer: getComputedStyle(m).pointerEvents,
	}))
);
console.log("modal stack:", JSON.stringify(stack, null, 1));
const backdrops = await page.evaluate(() => document.querySelectorAll(".modal-backdrop").length);
console.log("backdrops:", backdrops);

await page.screenshot({ path: "shots/probe-offline.png", fullPage: false });

console.log("errors:", errors.length ? `\n  - ${errors.join("\n  - ")}` : "(none)");
await browser.close();
