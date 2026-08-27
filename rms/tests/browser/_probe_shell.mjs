/** Minimal repro of the CI failure: log in, open the POS, report what is actually
 *  on screen instead of timing out silently. */
import { chromium } from "playwright";

const BASE = process.env.RMS_BASE || "http://localhost:8005";
const errors = [];

const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await (await browser.newContext()).newPage();
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));

await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
await page.fill("#login_email", "Administrator");
await page.fill("#login_password", "admin");
await page.click("button.btn-login, .btn-login, button[type=submit]");
await page.waitForURL(/\/(app|desk)/, { timeout: 30000 });
console.log("logged in");

await page.goto(`${BASE}/desk/rms-pos`, { waitUntil: "domcontentloaded" });
try {
	await page.waitForSelector(".rms-pos-shell", { timeout: 15000 });
	console.log("RESULT: shell rendered");
} catch {
	console.log("RESULT: NO SHELL");
}

console.log("url    :", page.url());
console.log(
	"body   :",
	(
		await page
			.locator("body")
			.innerText()
			.catch(() => "")
	)
		.replace(/\s+/g, " ")
		.slice(0, 300)
);
console.log(
	"page js:",
	await page.evaluate(() => {
		const p = window.frappe && frappe.pages && frappe.pages["rms-pos"];
		return p ? `loaded, keys=${Object.keys(p).join(",")}` : "frappe.pages['rms-pos'] MISSING";
	})
);
console.log("errors :", errors.length ? errors.join("\n         ") : "(none)");

await browser.close();
