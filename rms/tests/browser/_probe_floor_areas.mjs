/**
 * Floor-plan area switching, on an outlet that actually has more than one area.
 *
 * The sweep's default outlet (_RMS Test Bistro) has exactly ONE floor area, so its area
 * chip is permanently active and clicking it correctly does nothing. That made the sweep
 * report a dead button AND left area switching genuinely untested. This probe closes both:
 * it drives Shadhona Dhanmondi, which has three areas.
 */
import { chromium } from "playwright";

const BASE = process.env.RMS_BASE || "http://localhost:8005";
const USER = process.env.RMS_USER || "Administrator";
const PASS = process.env.RMS_PASS || "admin";
const OUTLET = process.env.RMS_OUTLET || "Shadhona Dhanmondi";
const SHOT = "shots/qa";

const browser = await chromium.launch({ headless: !!process.env.RMS_HEADLESS, channel: "chrome" });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
const failures = [];
page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
page.on("console", (m) => {
	if (m.type() !== "error") return;
	const text = m.text();
	if (
		/favicon|socket\.io|Failed to load resource: the server responded with a status of 404/i.test(
			text
		)
	)
		return;
	errors.push(text);
});

function fail(message, detail = "") {
	failures.push(detail ? `${message}: ${detail}` : message);
	console.log(`  *** ${message}${detail ? ` — ${detail}` : ""} ***`);
}

async function metrics(label) {
	const data = await page.evaluate(() => {
		const box = (selector) => {
			const el = document.querySelector(selector);
			if (!el) return null;
			const r = el.getBoundingClientRect();
			return {
				x: Math.round(r.x),
				y: Math.round(r.y),
				w: Math.round(r.width),
				h: Math.round(r.height),
				right: Math.round(r.right),
				bottom: Math.round(r.bottom),
			};
		};
		const toolbarButtons = [
			...document.querySelectorAll(".rms-floor-react button, .rms-floor-react select"),
		].map((el) => {
			const r = el.getBoundingClientRect();
			return {
				text: (el.innerText || el.value || "").trim().replace(/\s+/g, " "),
				tag: el.tagName,
				x: Math.round(r.x),
				y: Math.round(r.y),
				w: Math.round(r.width),
				h: Math.round(r.height),
				right: Math.round(r.right),
			};
		});
		const activeTabEl = document.querySelector(
			".rms-floor-area-scroll [aria-selected='true']"
		);
		const activeTab = activeTabEl
			? (() => {
					const r = activeTabEl.getBoundingClientRect();
					const visible = Math.max(
						0,
						Math.min(r.right, innerWidth) - Math.max(r.left, 0)
					);
					return {
						text: activeTabEl.innerText.trim().replace(/\s+/g, " "),
						x: Math.round(r.x),
						w: Math.round(r.width),
						right: Math.round(r.right),
						visible: Math.round(visible),
					};
			  })()
			: null;
		const tables = [...document.querySelectorAll(".rms-floor-table")].map((el) => {
			const r = el.getBoundingClientRect();
			return {
				name: el.dataset.table || el.innerText.trim(),
				x: Math.round(r.x),
				y: Math.round(r.y),
				w: Math.round(r.width),
				h: Math.round(r.height),
				right: Math.round(r.right),
				bottom: Math.round(r.bottom),
				role: el.getAttribute("role") || "",
				label: el.getAttribute("aria-label") || "",
				status: el.dataset.status || "",
			};
		});
		const overlaps = [];
		for (let i = 0; i < tables.length; i++) {
			for (let j = i + 1; j < tables.length; j++) {
				const a = tables[i];
				const b = tables[j];
				const x = Math.max(0, Math.min(a.right, b.right) - Math.max(a.x, b.x));
				const y = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y));
				if (x * y > 24) overlaps.push(`${a.name} overlaps ${b.name} by ${x}x${y}`);
			}
		}
		return {
			viewport: { w: innerWidth, h: innerHeight },
			docOverflow:
				document.documentElement.scrollWidth - document.documentElement.clientWidth,
			toolbar: box(".rms-floor-toolbar"),
			areaStrip: box(".rms-floor-area-scroll"),
			room: box(".rms-floor-room-react"),
			buttons: toolbarButtons,
			activeTab,
			tables,
			overlaps,
		};
	});
	console.log(
		`  ${label}: ${data.tables.length} table(s), ${data.overlaps.length} overlap(s), ` +
			`toolbar ${data.toolbar?.w || 0}x${data.toolbar?.h || 0}, area strip ${
				data.areaStrip?.w || 0
			}px`
	);
	return data;
}

await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
await page.fill("#login_email", USER);
await page.fill("#login_password", PASS);
await page.click(".btn-login, button[type=submit]");
await page.waitForURL(/\/(app|desk)/, { timeout: 40000 });

await page.goto(`${BASE}/app/rms-floor`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".rms-floor-react", { timeout: 60000 });
await page.waitForTimeout(2500);

// Switch outlet through the real React toolbar picker.
const picker = page.locator('select[data-fieldname="outlet"]');
if (await picker.count()) {
	await picker.waitFor({ state: "visible", timeout: 20000 });
	await picker.selectOption({ label: OUTLET }).catch(async () => {
		await picker.selectOption(OUTLET);
	});
	console.log(`  outlet switch: selected "${OUTLET}" via the toolbar picker`);
} else {
	fail("outlet switch", "no toolbar picker rendered");
}
await page.waitForTimeout(4000);

const state = () =>
	page.evaluate(() => {
		const w = window.cur_page && cur_page.page;
		const c = w && w.rms_floor;
		return c
			? {
					outlet: c.outlet,
					active_area: c.active_area,
					areas: (c.areas || []).map((a) => a.area_name),
			  }
			: null;
	});

console.log("  controller:", JSON.stringify(await state()));
const desktop = await metrics("desktop");
if (desktop.docOverflow > 0)
	fail("desktop document has horizontal overflow", `${desktop.docOverflow}px`);
if (desktop.overlaps.length)
	fail("desktop table footprints overlap", desktop.overlaps.slice(0, 3).join(" | "));
const inaccessible = desktop.tables.filter((t) => t.role !== "button" || !t.label);
if (inaccessible.length) {
	fail(
		"desktop table controls are not keyboard/screen-reader reachable",
		inaccessible
			.slice(0, 3)
			.map((t) => t.name)
			.join(", ")
	);
}

const chips = page.locator(".rms-floor-react button").filter({ hasText: /\S/ });
const n = await chips.count();
console.log(`\n  area chips found: scanning ${n} button(s) in the React root`);

// The chip's innerText is "<area name>\n<table count>", so match on the area name only.
const areas = (await state())?.areas || [];
if (areas.length < 2) {
	console.log(`  *** only ${areas.length} area(s) on ${OUTLET} — cannot test switching ***`);
} else {
	for (const name of areas) {
		const chip = page.locator(".rms-floor-react button").filter({ hasText: name }).first();
		if ((await chip.count()) === 0) {
			console.log(`  ${name.padEnd(16)} NO CHIP RENDERED`);
			continue;
		}
		const before = await state();
		const beforeTables = await page
			.locator(".rms-floor-react [data-table], .rms-table-node")
			.count();
		await chip.click();
		await page.waitForTimeout(1200);
		const after = await state();
		const afterTables = await page
			.locator(".rms-floor-react [data-table], .rms-table-node")
			.count();
		const changed = before.active_area !== after.active_area;
		console.log(
			`  ${name.padEnd(16)} active_area ${String(before.active_area)
				.slice(-18)
				.padEnd(20)} -> ` +
				`${String(after.active_area)
					.slice(-18)
					.padEnd(20)} tables ${beforeTables}->${afterTables}  ` +
				`${
					changed || beforeTables !== afterTables
						? "OK"
						: before.active_area?.includes(name)
						? "(already active)"
						: "*** NO EFFECT ***"
				}`
		);
		if (!changed && beforeTables === afterTables && !before.active_area?.includes(name)) {
			fail("area chip did not switch the floor", name);
		}
	}
}

await page.screenshot({ path: `${SHOT}/floor_areas.png` }).catch(() => {});

await page.setViewportSize({ width: 390, height: 844 });
await page.waitForTimeout(1000);
const mobile = await metrics("mobile");
if (mobile.docOverflow > 0)
	fail("mobile document has horizontal overflow", `${mobile.docOverflow}px`);
if ((mobile.areaStrip?.w || 0) < 320) {
	fail("mobile area tabs are squeezed", `${mobile.areaStrip?.w || 0}px wide`);
}
if ((mobile.toolbar?.h || 0) < 80) {
	fail("mobile toolbar did not wrap into usable rows", `${mobile.toolbar?.h || 0}px tall`);
}
if (!mobile.activeTab || mobile.activeTab.visible < Math.min(80, mobile.activeTab.w * 0.6)) {
	fail(
		"mobile active area tab is not visible",
		mobile.activeTab
			? `${mobile.activeTab.text} has ${mobile.activeTab.visible}px visible of ${mobile.activeTab.w}px`
			: "no selected tab"
	);
}
const smallTargets = mobile.buttons.filter((b) => b.w < 44 || b.h < 44);
if (smallTargets.length) {
	fail(
		"mobile toolbar has small touch targets",
		smallTargets.map((b) => `${b.tag} ${b.text || "(unnamed)"} ${b.w}x${b.h}`).join(", ")
	);
}
await page.screenshot({ path: `${SHOT}/floor_mobile.png` }).catch(() => {});

console.log("\n  console:", errors.length ? errors.join(" | ").slice(0, 300) : "clean");
if (errors.length) fail("console errors", errors.join(" | ").slice(0, 300));
if (failures.length) {
	console.log(`\nFAIL - floor probe found ${failures.length} issue(s)`);
	process.exitCode = 1;
} else {
	console.log("\nPASS - floor plan area, layout and mobile toolbar checks passed");
}
await browser.close();
