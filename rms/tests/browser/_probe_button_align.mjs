/** The scoped preflight sets `text-align: inherit` on button, dropping the UA default of
 *  center. Any button that relied on that default now renders its label hard against the
 *  left edge. This finds them: buttons whose text is neither centred by text-align nor by
 *  a flex justify, and which have real slack between the label and the box. */
import { chromium } from "playwright";

const BASE = process.env.RMS_BASE || "http://localhost:8005";
const OUTLET = process.env.RMS_OUTLET || "_RMS Test Bistro";

const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await (
	await browser.newContext({ viewport: { width: 1440, height: 900 } })
).newPage();

await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
await page.fill("#login_email", "Administrator");
await page.fill("#login_password", "admin");
await page.click("button.btn-login, .btn-login, button[type=submit]");
await page.waitForURL(/\/(app|desk)/, { timeout: 30000 });

const screens = [
	["pos", "/desk/rms-pos", ".rms-pos-react"],
	["kds", "/desk/rms-kds", ".rms-kds-react"],
	["orders", "/desk/rms-orders", ".rms-orders-react"],
];

for (const [name, url, root] of screens) {
	await page.goto(`${BASE}${url}`, { waitUntil: "domcontentloaded" });
	await page.waitForSelector(root, { timeout: 60000 });
	await page.waitForTimeout(1500);
	const sel = page.locator('select[data-fieldname="outlet"]');
	if (await sel.count()) {
		try {
			await sel.selectOption({ label: OUTLET });
		} catch {
			/* already right */
		}
	}
	await page.waitForTimeout(3000);

	const offenders = await page.evaluate((rootSel) => {
		const out = [];
		const root = document.querySelector(rootSel);
		if (!root) return out;
		for (const b of root.querySelectorAll("button")) {
			const cs = getComputedStyle(b);
			const r = b.getBoundingClientRect();
			if (!r.width || !r.height) continue;
			// A flex/grid button centring its children is fine, however it aligns text.
			const centredByFlex =
				(cs.display.includes("flex") || cs.display.includes("grid")) &&
				(cs.justifyContent === "center" || cs.textAlign === "center");
			if (centredByFlex || cs.textAlign === "center") continue;
			// Measure the label's own box; slack means the label sits off to one side.
			const range = document.createRange();
			range.selectNodeContents(b);
			const t = range.getBoundingClientRect();
			const slack = r.width - t.width;
			if (t.width && slack > 12) {
				out.push({
					text: (b.innerText || "").trim().slice(0, 28),
					cls: b.className.slice(0, 90),
					textAlign: cs.textAlign,
					display: cs.display,
					btnW: Math.round(r.width),
					textW: Math.round(t.width),
					leftGap: Math.round(t.left - r.left),
					rightGap: Math.round(r.right - t.right),
				});
			}
		}
		// De-duplicate the repeated cards.
		const seen = new Set();
		return out.filter((o) => {
			const k = o.cls + o.text;
			if (seen.has(k)) return false;
			seen.add(k);
			return true;
		});
	}, root);

	console.log(`\n===== ${name.toUpperCase()} — buttons not centred (${offenders.length}) =====`);
	offenders.forEach((o) => console.log(" ", JSON.stringify(o)));
}

await browser.close();
