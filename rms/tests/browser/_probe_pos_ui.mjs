/** Eyeball the redesigned POS: confirm React actually mounted (the fallback renders a
 *  perfectly plausible screen, so counting items proves nothing), then shoot it. */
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

await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
await page.fill("#login_email", "Administrator");
await page.fill("#login_password", "admin");
await page.click("button.btn-login, .btn-login, button[type=submit]");
await page.waitForURL(/\/(app|desk)/, { timeout: 30000 });

await page.goto(`${BASE}/desk/rms-pos`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".rms-pos-shell", { timeout: 90000 });
console.log("react root  :", await page.locator(".rms-pos-react").count());
console.log("legacy body :", await page.locator(".rms-pos-legacy").count());

await page.locator('select[data-fieldname="outlet"]').selectOption(OUTLET);
await page.waitForSelector(".rms-item-card", { timeout: 30000 });
await page.waitForTimeout(1200);
console.log("items       :", await page.locator(".rms-item-card").count());
console.log("categories  :", await page.locator(".rms-group-select option").count());
console.log("tenders     :", await page.locator(".rms-tender").count());
await page.screenshot({ path: "shots/pos-01-empty.png" });

// One tap adds one; the tile's own stepper must not double-fire through the card.
await page.locator(".rms-item-card", { hasText: "Burger" }).first().click();
await page.waitForTimeout(600);
const lines = await page.locator(".rms-cart-line").count();
const badge = await page
	.locator(".rms-item-card", { hasText: "Burger" })
	.first()
	.locator(".rms-line-qty")
	.innerText();
console.log(`after 1 tap : ${lines} cart line(s), tile badge ${badge.trim()}`);

// And the tile stepper's + must add exactly one more.
await page.locator(".rms-item-card", { hasText: "Burger" }).first().locator(".rms-qty-up").click();
await page.waitForTimeout(600);
console.log(
	"after tile + :",
	(
		await page
			.locator(".rms-item-card", { hasText: "Burger" })
			.first()
			.locator(".rms-line-qty")
			.innerText()
	).trim()
);

await page.locator(".rms-item-card").nth(3).click();
await page.waitForTimeout(400);
await page.locator(".rms-tender").first().click();
await page.waitForTimeout(400);
console.log("cart lines  :", await page.locator(".rms-cart-line").count());
console.log("grand total :", (await page.locator(".rms-grand").innerText()).replace(/\s+/g, " "));
console.log("pay enabled :", await page.locator(".rms-pay").isEnabled());
await page.screenshot({ path: "shots/pos-02-cart.png" });

console.log("errors      :", errors.length ? `\n  - ${errors.join("\n  - ")}` : "(none)");
await browser.close();
