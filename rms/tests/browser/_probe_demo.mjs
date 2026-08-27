/** One-off: shoot the demo outlet's POS, floor plan and KDS to confirm the seed renders. */
import { chromium } from "playwright";

const BASE = process.env.RMS_BASE || "http://localhost:8005";
const OUTLET = process.env.RMS_OUTLET || "Shadhona Dhanmondi";

const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });

const errors = [];
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));

await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
await page.fill("#login_email", "Administrator");
await page.fill("#login_password", "admin");
await page.click("button.btn-login, .btn-login, button[type=submit]");
await page.waitForURL(/\/(app|desk)/, { timeout: 30000 });

// ---------------------------------------------------------------------- POS ---
await page.goto(`${BASE}/desk/rms-pos`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".rms-pos-shell", { timeout: 90000 });
await page.locator('select[data-fieldname="outlet"]').selectOption(OUTLET);
await page.waitForSelector(".rms-item-card", { timeout: 30000 });
await page.waitForTimeout(2500);

const cards = await page.locator(".rms-item-card").count();
const imgs = await page.locator(".rms-item-card img").count();
const broken = await page.evaluate(
	() =>
		[...document.querySelectorAll(".rms-item-card img")].filter((i) => !i.naturalWidth).length
);
console.log("POS   react root :", await page.locator(".rms-pos-react").count());
console.log("POS   item cards :", cards, "| with <img>:", imgs, "| failed to load:", broken);
console.log("POS   categories :", await page.locator(".rms-group-select option").count());
console.log("POS   tenders    :", await page.locator(".rms-tender").count());
await page.screenshot({ path: "shots/demo-pos.png" });

// --------------------------------------------------------------- floor plan ---
await page.goto(`${BASE}/desk/rms-floor`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".rms-floor-shell", { timeout: 60000 });
await page.locator('select[data-fieldname="outlet"]').selectOption(OUTLET);
await page.waitForTimeout(2500);
console.log("FLOOR react root :", await page.locator(".rms-floor-react").count());
console.log("FLOOR tables     :", await page.locator(".rms-floor-table").count());
await page.screenshot({ path: "shots/demo-floor.png" });

// ---------------------------------------------------------------------- KDS ---
await page.goto(`${BASE}/desk/rms-kds`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".rms-kds-react", { timeout: 60000 });
await page.locator('select[data-fieldname="outlet"]').selectOption(OUTLET);
await page.waitForTimeout(3500);
console.log("KDS   tickets    :", await page.locator("[data-ticket]").count());
await page.screenshot({ path: "shots/demo-kds.png" });

console.log("console errors   :", errors.length ? errors.slice(0, 5) : "none");
await browser.close();
