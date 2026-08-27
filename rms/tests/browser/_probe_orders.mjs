/** Both screens after the split: the till's toolbar, and the board that took the strip. */
import { chromium } from "playwright";
const BASE = "http://localhost:8005";
const OUTLET = "_RMS Test Bistro";
const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await (
	await browser.newContext({ viewport: { width: 1440, height: 900 } })
).newPage();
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
await page.locator('select[data-fieldname="outlet"]').selectOption(OUTLET);
await page.waitForSelector(".rms-item-card", { timeout: 30000 });
await page.waitForTimeout(2500);

const fit = await page.evaluate(() => {
	const b = (s) => {
		const e = document.querySelector(s);
		if (!e) return null;
		const r = e.getBoundingClientRect();
		return { top: Math.round(r.top), h: Math.round(r.height) };
	};
	return {
		grid: b(".rms-item-grid"),
		strip: b(".rms-order-line"),
		activeChip: document.querySelectorAll(".rms-active-chip").length,
		selects: document.querySelectorAll('select[data-fieldname="outlet"]').length,
	};
});
console.log("POS:", JSON.stringify(fit));
await page.screenshot({ path: "shots/pos-final.png" });

await page.locator(".rms-active-chip").click();
await page.waitForSelector(".rms-orders-board", { timeout: 30000 });
await page.waitForTimeout(2500);
console.log("board cards:", await page.locator(".rms-order-card").count());
await page.screenshot({ path: "shots/orders-board.png" });
console.log("errors:", errors.length ? `\n  - ${errors.join("\n  - ")}` : "(none)");
await browser.close();
