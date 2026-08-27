/** Walks POS, KDS and Orders after the stylesheet change: confirms the hashed bundle is
 *  what actually loads, that React mounted on each, and that no class on the page is
 *  missing a rule. Screenshots each for eyeballing. */
import { chromium } from "playwright";

const BASE = process.env.RMS_BASE || "http://localhost:8005";
const OUTLET = process.env.RMS_OUTLET || "_RMS Test Bistro";

const browser = await chromium.launch({ channel: "chrome", headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();

const bad = [];
page.on("response", (r) => r.status() >= 400 && bad.push(`${r.status()} ${r.url()}`));
page.on("pageerror", (e) => bad.push(`pageerror: ${e.message}`));

await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
await page.fill("#login_email", "Administrator");
await page.fill("#login_password", "admin");
await page.click("button.btn-login, .btn-login, button[type=submit]");
await page.waitForURL(/\/(app|desk)/, { timeout: 30000 });

const screens = [
	{ name: "pos", url: "/desk/rms-pos", ready: ".rms-pos-shell", react: ".rms-pos-react" },
	{
		name: "kds",
		url: "/desk/rms-kds",
		ready: ".rms-kds-shell,.rms-kds",
		react: ".rms-kds-react",
	},
	{
		name: "orders",
		url: "/desk/rms-orders",
		ready: ".rms-orders-shell,.rms-orders",
		react: ".rms-orders-react",
	},
	{
		name: "floor",
		url: "/desk/rms-floor",
		ready: ".rms-floor-react,.rms-floor",
		react: ".rms-floor-react",
	},
];

for (const s of screens) {
	console.log(`\n===== ${s.name.toUpperCase()} (${s.url}) =====`);
	await page.goto(`${BASE}${s.url}`, { waitUntil: "domcontentloaded" });
	try {
		await page.waitForSelector(s.ready, { timeout: 60000 });
	} catch {
		console.log("  !! ready selector never appeared:", s.ready);
	}
	const picker = page.locator('select[data-fieldname="outlet"]');
	if (await picker.count()) {
		try {
			await picker.selectOption({ label: OUTLET });
		} catch {
			/* some screens preselect */
		}
	}
	await page.waitForTimeout(2500);

	console.log("  react root  :", await page.locator(s.react).count());
	const css = await page.evaluate(() =>
		[...document.querySelectorAll('link[rel="stylesheet"]')]
			.map((l) => l.getAttribute("href"))
			.filter((h) => /rms/.test(h))
	);
	console.log("  rms css     :", css.join(", ") || "(NONE — stylesheet not loading!)");

	const missing = await page.evaluate((rootSel) => {
		const defined = new Set();
		const walk = (rules) => {
			for (const r of rules) {
				if (r.cssRules) walk(r.cssRules);
				if (!r.selectorText) continue;
				for (const m of r.selectorText.matchAll(/\.((?:\\.|[\w-])+)/g))
					defined.add(m[1].replace(/\\/g, ""));
			}
		};
		for (const sh of document.styleSheets) {
			try {
				walk(sh.cssRules);
			} catch {
				/* cross-origin */
			}
		}
		const root =
			document.querySelector(rootSel) || document.querySelector(".layout-main-section");
		if (!root) return ["(no root found)"];
		const miss = new Set();
		for (const el of root.querySelectorAll("*"))
			for (const c of el.classList) if (!defined.has(c)) miss.add(c);
		return [...miss];
	}, s.react);
	console.log("  no-rule cls :", missing.length ? missing.join(", ") : "(none)");

	await page.screenshot({ path: `shots/after-${s.name}.png`, fullPage: false });
}

console.log("\nfailed requests / errors:", bad.length ? [...new Set(bad)] : "(none)");
await browser.close();
