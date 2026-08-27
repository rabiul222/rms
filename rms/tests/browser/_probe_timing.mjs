/**
 * Page render timing, and the empty-save feedback check, both isolated from the sweep.
 *
 * The sweep reported page/rms-kds and page/rms-orders exceeding a 120s budget, but the
 * sweep also runs slow-mo and snapshots `.page-body` innerHTML twice per probed button —
 * on a board carrying 153 live tickets that is expensive. Measuring the bare navigation
 * is the only way to tell a slow PRODUCT from a slow PROBE.
 */
import { chromium } from "playwright";

const BASE = process.env.RMS_BASE || "http://localhost:8005";
const USER = process.env.RMS_USER || "Administrator";
const PASS = process.env.RMS_PASS || "admin";

const browser = await chromium.launch({ headless: true, channel: "chrome" }); // no slowMo
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
await page.fill("#login_email", USER);
await page.fill("#login_password", PASS);
await page.click(".btn-login, button[type=submit]");
await page.waitForURL(/\/(app|desk)/, { timeout: 40000 });

console.log("\n=== bare navigation timing (no clicking, no slow-mo) =============");
const PAGES = [
	["rms-pos", ".rms-pos-react"],
	["rms-floor", ".rms-floor-react"],
	["rms-kds", ".rms-kds-react, .rms-station-chip, .rms-kds-board"],
	["rms-orders", ".rms-orders-react, .rms-order-card, .page-body"],
];
for (const [route, sel] of PAGES) {
	const t0 = Date.now();
	await page.goto(`${BASE}/app/${route}`, { waitUntil: "domcontentloaded" });
	const nav = Date.now() - t0;
	let painted = -1;
	try {
		await page.waitForSelector(sel, { timeout: 60000 });
		painted = Date.now() - t0;
	} catch {
		/* left as -1 */
	}
	// How heavy is the resulting DOM? This is what makes an innerHTML snapshot costly.
	const size = await page.evaluate(() => {
		const b = document.querySelector(".page-body");
		return {
			nodes: document.querySelectorAll("*").length,
			bodyChars: b ? b.innerHTML.length : 0,
		};
	});
	console.log(
		`  ${route.padEnd(11)} nav ${String(nav).padStart(5)}ms  content ${String(
			painted
		).padStart(6)}ms  ` +
			`DOM ${String(size.nodes).padStart(5)} nodes  .page-body ${(
				size.bodyChars / 1024
			).toFixed(0)}KB`
	);
}

console.log("\n=== empty save on new/rms-floor-area =============================");
await page.goto(`${BASE}/app/rms-floor-area/new`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(3500);
const before = page.url();
await page.keyboard.press("Control+S").catch(() => {});
await page.waitForTimeout(2500);

const feedback = await page.evaluate(() => ({
	url: location.pathname,
	invalidFields: document.querySelectorAll(
		".has-error, .form-control.invalid, [data-fieldname].has-error"
	).length,
	msgprint: (document.querySelector(".modal.show .modal-body")?.innerText || "")
		.trim()
		.slice(0, 200),
	alerts: Array.from(document.querySelectorAll(".desk-alert, .alert-message"))
		.map((a) => a.innerText.trim())
		.join(" | ")
		.slice(0, 200),
	freeze: !!document.querySelector(".freeze:not([style*='display: none'])"),
}));
console.log(`  url unchanged : ${before.endsWith("/new") && feedback.url.includes("new")}`);
console.log(`  invalid fields: ${feedback.invalidFields}`);
console.log(`  dialog        : ${feedback.msgprint || "(none)"}`);
console.log(`  alerts        : ${feedback.alerts || "(none)"}`);

// What does the DocType actually require? A form with no mandatory fields SHOULD save.
const meta = await page.evaluate(async () => {
	const r = await frappe.call({
		method: "frappe.client.get",
		args: { doctype: "DocType", name: "RMS Floor Area" },
	});
	return (r.message.fields || [])
		.filter((f) => f.reqd)
		.map((f) => `${f.fieldname} (${f.fieldtype})`);
});
console.log(
	`  mandatory     : ${meta.length ? meta.join(", ") : "(none — an empty save is legitimate)"}`
);

await browser.close();
