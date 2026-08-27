import { chromium } from "playwright";
import { mkdirSync } from "node:fs";

const BASE = process.env.RMS_BASE || "http://localhost:8005";
const TOKEN = process.env.TOKEN;

if (!TOKEN) {
	console.log("FAIL: set TOKEN to a real RMS Dining Table qr_token");
	process.exit(1);
}

mkdirSync("shots", { recursive: true });

const browser = await chromium.launch({
	channel: "chrome",
	headless: process.env.RMS_HEADLESS !== "0",
});
const context = await browser.newContext({
	viewport: { width: 390, height: 844 },
	userAgent:
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 " +
		"(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
});
const page = await context.newPage();

const bad = [];
page.on("pageerror", (e) => bad.push(`pageerror: ${e.message}`));
page.on("console", (m) => {
	if (m.type() === "error" && !/404|favicon|socket\.io/i.test(m.text())) {
		bad.push(`console: ${m.text().slice(0, 300)}`);
	}
});

await page.goto(`${BASE}/table?t=${encodeURIComponent(TOKEN)}`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".g-item", { timeout: 30000 });
await page.waitForTimeout(1000);

const data = await page.evaluate(() => {
	const visible = (el) => {
		if (!el) return false;
		const r = el.getBoundingClientRect();
		const cs = getComputedStyle(el);
		return r.width > 0 && r.height > 0 && cs.display !== "none" && cs.visibility !== "hidden";
	};
	const touchTargets = [...document.querySelectorAll("button, input[type='search']")]
		.filter(visible)
		.map((el) => {
			const r = el.getBoundingClientRect();
			return {
				text: (
					el.innerText ||
					el.value ||
					el.placeholder ||
					el.getAttribute("aria-label") ||
					""
				).trim(),
				width: Math.round(r.width),
				height: Math.round(r.height),
			};
		});

	return {
		who: window.frappe?.session?.user,
		items: document.querySelectorAll(".g-item").length,
		groups: document.querySelectorAll(".g-group").length,
		closed: visible(document.querySelector(".g-closed")),
		navbarVisible: visible(document.querySelector(".navbar")),
		barVisible: visible(document.querySelector("#g-bar")),
		qtyControls: document.querySelectorAll(".g-qty").length,
		fallbackThumbs: document.querySelectorAll(".g-thumb-fallback").length,
		overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
		smallTargets: touchTargets.filter((t) => t.width < 44 || t.height < 44),
	};
});

console.log("guest menu:", JSON.stringify(data, null, 2));
if (bad.length) console.log("browser errors:", JSON.stringify(bad, null, 2));

if (bad.length) {
	console.log("FAIL: guest page logged browser errors");
	process.exit(1);
}
if (data.who !== "Guest") {
	console.log(`FAIL: guest page ran as ${data.who}, expected Guest`);
	process.exit(1);
}
if (!data.items || !data.groups) {
	console.log("FAIL: guest menu did not render items and groups");
	process.exit(1);
}
if (data.navbarVisible) {
	console.log("FAIL: public website navbar is visible on the QR menu");
	process.exit(1);
}
if (data.overflow > 0) {
	console.log(`FAIL: guest menu has ${data.overflow}px horizontal overflow`);
	process.exit(1);
}
if (data.smallTargets.length) {
	console.log(`FAIL: touch targets below 44px: ${JSON.stringify(data.smallTargets)}`);
	process.exit(1);
}
if (data.closed && (data.barVisible || data.qtyControls)) {
	console.log("FAIL: closed service still shows basket or quantity controls");
	process.exit(1);
}
if (!data.closed && (!data.barVisible || !data.qtyControls)) {
	console.log("FAIL: open service is missing basket or quantity controls");
	process.exit(1);
}

if (!data.closed) {
	await page.locator("[data-inc]").first().click();
	await page.waitForTimeout(300);
	const added = await page.evaluate(() => ({
		qty: (document.querySelector("[data-qty]")?.textContent || "").trim(),
		steppers: [...document.querySelectorAll(".g-item .g-qty")].filter(
			(el) => el.querySelector("[data-dec]") && el.querySelector("[data-qty]")
		).length,
		barCount: (document.querySelector("#g-bar-count")?.textContent || "").trim(),
		basketDisabled: document.querySelector("#g-bar-view")?.disabled,
		decStyle: (() => {
			const el = document.querySelector(".g-item .g-qty [data-act='dec']");
			if (!el) return null;
			const cs = getComputedStyle(el);
			return { color: cs.color, background: cs.backgroundColor, border: cs.borderTopColor };
		})(),
	}));
	console.log("after add:", JSON.stringify(added, null, 2));
	if (
		added.qty !== "1" ||
		!added.steppers ||
		!/1/.test(added.barCount) ||
		added.basketDisabled
	) {
		console.log("FAIL: adding an item did not reveal the stepper and enable the basket");
		process.exit(1);
	}
	if (
		!added.decStyle ||
		added.decStyle.color === "rgb(17, 24, 39)" ||
		added.decStyle.background === "rgb(251, 253, 251)"
	) {
		console.log("FAIL: decrement button still uses the low-contrast neutral treatment");
		process.exit(1);
	}
}

await page.screenshot({ path: "shots/guest-menu-task5-after-mobile.png", fullPage: false });
await page.screenshot({ path: "shots/guest-menu-task5-after-mobile-full.png", fullPage: true });

console.log("\nPASS - guest QR menu renders cleanly on mobile\n");
await browser.close();
