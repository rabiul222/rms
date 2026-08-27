/**
 * Where does the KDS page budget actually go?
 *
 * The sweep's 120s per-page watchdog has fired on rms-kds three runs running, and two
 * fixes aimed at guesses (innerHTML snapshots, then an O(controls x depth) ancestor walk)
 * did not clear it. Guessing a third time is not diagnosis — this times each phase of a
 * visit separately so the real cost is named rather than inferred.
 *
 * The page itself paints in ~250ms (_probe_timing.mjs), so any large number here is the
 * harness, not the product.
 */
import { chromium } from "playwright";

const BASE = process.env.RMS_BASE || "http://localhost:8005";
const USER = process.env.RMS_USER || "Administrator";
const PASS = process.env.RMS_PASS || "admin";
const ROUTE = process.env.RMS_ROUTE || "rms-kds";

const CONTENT = ".layout-main-section, .page-body, .page-content";

const browser = await chromium.launch({ headless: true, channel: "chrome" });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
await page.fill("#login_email", USER);
await page.fill("#login_password", PASS);
await page.click(".btn-login, button[type=submit]");
await page.waitForURL(/\/(app|desk)/, { timeout: 40000 });

const time = async (label, fn) => {
	const t = Date.now();
	let note = "";
	try {
		note = (await fn()) ?? "";
	} catch (e) {
		note = `ERR ${e.message.slice(0, 60)}`;
	}
	console.log(`  ${label.padEnd(28)} ${String(Date.now() - t).padStart(7)}ms  ${note}`);
};

console.log(`\n=== phase costs on /app/${ROUTE} ================================`);

await time("goto", async () => {
	await page.goto(`${BASE}/app/${ROUTE}`, { waitUntil: "domcontentloaded", timeout: 60000 });
});

await time("wait for router", async () => {
	await page
		.waitForFunction(
			() => !!(window.frappe && frappe.router && frappe.router.current_route),
			null,
			{
				timeout: 45000,
			}
		)
		.catch(() => "(timed out)");
});

await time("wait for unfreeze", async () => {
	await page
		.waitForFunction(
			() => {
				const f = document.querySelector(".freeze, .freeze-message-container");
				return !f || f.offsetParent === null;
			},
			null,
			{ timeout: 15000 }
		)
		.catch(() => "(timed out)");
});

await time("DOM census", async () => {
	const n = await page.evaluate(() => ({
		all: document.querySelectorAll("*").length,
		controls: document.querySelectorAll(
			".layout-main-section button, .layout-main-section a[href], .layout-main-section .btn"
		).length,
	}));
	return `${n.all} nodes, ${n.controls} controls in content`;
});

await time("body.innerText (checkNotFound)", async () => {
	const t = await page.locator("body").innerText();
	return `${(t.length / 1024).toFixed(0)}KB of text`;
});

await time("checkOverflow", async () => {
	await page.evaluate(() => ({
		scroll: document.documentElement.scrollWidth,
		client: document.documentElement.clientWidth,
	}));
});

await time("mark scrollers", async () => {
	const n = await page.evaluate((content) => {
		let marked = 0;
		for (const el of document.querySelectorAll(content + ", " + content + " *")) {
			const cs = getComputedStyle(el);
			if (
				/(auto|scroll)/.test(cs.overflowX + cs.overflowY) &&
				(el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1)
			) {
				el.setAttribute("data-qa-scroller", "1");
				marked++;
			}
		}
		return marked;
	}, CONTENT);
	return `${n} scrollable container(s)`;
});

await time("checkDeadControls (capped 600)", async () => {
	const n = await page.evaluate((content) => {
		const sel = "button, a[href], [role=button], .btn";
		let nodes = [];
		for (const root of document.querySelectorAll(content))
			nodes.push(...root.querySelectorAll(sel));
		nodes = nodes.slice(0, 600);
		let zero = 0;
		for (const el of nodes) {
			const cs = getComputedStyle(el);
			if (cs.display === "none") continue;
			const r = el.getBoundingClientRect();
			if (r.width === 0 || r.height === 0) zero++;
		}
		return `${nodes.length} scanned, ${zero} zero-size`;
	}, CONTENT);
	return n;
});

await time("page-body signature (probe snap)", async () => {
	const sig = await page.locator(".page-body").evaluate((el) => {
		let classes = "";
		const kids = el.querySelectorAll("*");
		for (const n of kids)
			classes += n.className && typeof n.className === "string" ? n.className : "";
		return `${kids.length}:${classes.length}:${el.textContent.length}`;
	});
	return sig;
});

await time("screenshot", async () => {
	await page.screenshot({ path: "shots/qa/_cost.png" });
});

await browser.close();
