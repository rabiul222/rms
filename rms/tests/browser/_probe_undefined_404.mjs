/**
 * Is the `/undefined` 404 ours?
 *
 * A `HTTP 404 on GET /undefined` appeared on workspace/rms in the run immediately after
 * the extend_bootinfo hook landed, and in none of the four runs before it. That timing
 * made it my change until proven otherwise.
 *
 * It is not. This probe is the evidence, and it is kept because the same 404 will show up
 * again on any cold boot and should not cost another investigation:
 *
 *   - CDP reports it as an **Image** requested by the **parser** on the `/desk` document.
 *   - The served HTML contains no "undefined" at all (grep: 0 occurrences).
 *   - A MutationObserver watching every added node finds no <img> carrying one.
 *   - Visiting `todo`, `user`, `item` and `rms` in one session produces it **once, during
 *     initial boot, on none of the four routes**.
 *
 * So: Frappe/ERPNext boot chrome, harmless, and only visible on a *cold* boot — which is
 * exactly what `frappe.cache.delete_key("bootinfo")` forces. `qa_sweep.mjs` now settles
 * the Desk after login so boot traffic is attributed to `login`, not to the first screen.
 */
import { chromium } from "playwright";

const BASE = process.env.RMS_BASE || "http://localhost:8005";
const USER = process.env.RMS_USER || "Administrator";
const PASS = process.env.RMS_PASS || "admin";

const browser = await chromium.launch({ headless: true, channel: "chrome" });
const context = await browser.newContext();

// innerHTML bypasses the .src setter, so watch the tree itself.
await context.addInitScript(() => {
	window.__imgs = [];
	new MutationObserver((muts) => {
		for (const m of muts)
			for (const n of m.addedNodes) {
				if (n.nodeType !== 1) continue;
				const imgs =
					n.tagName === "IMG"
						? [n]
						: n.querySelectorAll
						? n.querySelectorAll("img")
						: [];
				for (const im of imgs) {
					const raw = im.getAttribute("src");
					if (raw && /undefined/.test(raw)) window.__imgs.push(raw);
				}
			}
	}).observe(document.documentElement, { childList: true, subtree: true });
});

const page = await context.newPage();
const cdp = await context.newCDPSession(page);
await cdp.send("Network.enable");
cdp.on("Network.requestWillBeSent", (e) => {
	if (/undefined/.test(e.request.url)) {
		console.log(`\n  ${e.request.url}`);
		console.log(`    type=${e.type}  document=${e.documentURL}`);
		console.log(`    initiator=${JSON.stringify(e.initiator)}`);
	}
});

const hits = {};
let current = "boot";
page.on("response", (r) => {
	if (r.status() >= 400 && /undefined/.test(r.url())) (hits[current] ??= []).push(r.url());
});

await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
await page.fill("#login_email", USER);
await page.fill("#login_password", PASS);
await page.click(".btn-login, button[type=submit]");
await page.waitForURL(/\/(app|desk)/, { timeout: 40000 });

// A pure Frappe page, a pure ERPNext page, and the RMS workspace. If RMS were the cause,
// `rms` would be the one that fires.
const ROUTES = ["todo", "user", "item", "rms"];
for (const route of ROUTES) {
	current = route;
	await page.goto(`${BASE}/app/${route}`, { waitUntil: "domcontentloaded" });
	await page.waitForTimeout(5000);
}

console.log("\n  404s by phase:");
for (const [k, v] of Object.entries(hits)) console.log(`    ${k.padEnd(8)} ${v.length}`);
console.log(`    routes with no hit: ${ROUTES.filter((r) => !hits[r]).join(", ") || "(none)"}`);
console.log(
	`  <img> nodes with an undefined src: ${
		(await page.evaluate(() => window.__imgs || [])).length
	}`
);
console.log(
	`  frappe.boot.rms_default_outlet = ${JSON.stringify(
		await page.evaluate(() => window.frappe?.boot?.rms_default_outlet)
	)}`
);

await browser.close();
