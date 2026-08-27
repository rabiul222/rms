/**
 * Focused NFR-02 probe: a visible KDS board must receive a newly fired kitchen order
 * over realtime and render it without waiting for the 15s poll fallback.
 */
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";

const BASE = process.env.RMS_BASE || "http://localhost:8005";
const USER = process.env.RMS_USER || "Administrator";
const PASS = process.env.RMS_PASS || "admin";
const OUTLET = process.env.RMS_OUTLET || "_RMS Test Bistro";
const BUDGET_MS = Number(process.env.KDS_BUDGET_MS || 2000);
const TRIALS = Number(process.env.KDS_TRIALS || 3);
const SHOTS = "shots";

mkdirSync(SHOTS, { recursive: true });

const browser = await chromium.launch({
	channel: "chrome",
	headless: process.env.RMS_HEADLESS !== "0",
});
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const kds = await context.newPage();
const actor = await context.newPage();
const errors = [];

for (const page of [kds, actor]) {
	page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
	page.on("console", (m) => {
		if (m.type() === "error" && !/socket\.io|favicon|404/i.test(m.text())) {
			errors.push(`console: ${m.text().slice(0, 300)}`);
		}
	});
}

async function login(page) {
	await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
	await page.fill("#login_email", USER);
	await page.fill("#login_password", PASS);
	await page.click("button.btn-login, .btn-login, button[type=submit]");
	await page.waitForURL(/\/(app|desk)/, { timeout: 40000 });
}

async function selectOutlet(page) {
	await page.waitForFunction(
		() => {
			const wrapper = window.cur_page && cur_page.page;
			const c = wrapper && (wrapper.rms_kds || wrapper.rms_pos);
			return Boolean(c && c.outlet);
		},
		null,
		{ timeout: 40000 }
	);

	const picker = page.locator('select[data-fieldname="outlet"]');
	if (await picker.count()) {
		await picker.waitFor({ state: "visible", timeout: 20000 });
		await picker.selectOption(OUTLET);
		await page.waitForTimeout(1200);
	}

	const current = await page.evaluate(() => {
		const wrapper = window.cur_page && cur_page.page;
		const c = wrapper && (wrapper.rms_kds || wrapper.rms_pos);
		return c ? c.outlet : null;
	});
	if (current !== OUTLET) {
		throw new Error(`screen selected outlet ${current}, expected ${OUTLET}`);
	}
}

async function ensureShiftAndItem(page) {
	return page.evaluate(async (outlet) => {
		const init = await frappe.call({
			method: "rms.api.pos.get_pos_init_data",
			args: { outlet },
		});
		if (!init.message.active_shift) {
			await frappe.call({
				method: "rms.api.shift.open_shift",
				args: { outlet, opening_float_cash: 1000 },
			});
		}
		const fresh = await frappe.call({
			method: "rms.api.pos.get_pos_init_data",
			args: { outlet },
		});
		const items = fresh.message.items || [];
		const item =
			items.find((i) => /burger/i.test(`${i.item_code} ${i.item_name}`)) ||
			items.find((i) => Number(i.rate || i.standard_rate || 0) > 0);
		if (!item) throw new Error(`no sellable item found for ${outlet}`);
		return {
			item_code: item.item_code,
			item_name: item.item_name,
			rate: Number(item.rate || item.standard_rate || 0),
		};
	}, OUTLET);
}

async function submitKitchenOrder(page, item, trial) {
	return page.evaluate(
		async ({ outlet, item, trial }) => {
			const payload = {
				outlet,
				order_type: "Counter",
				idempotency_key: `kds-realtime-${Date.now()}-${trial}-${Math.random()
					.toString(36)
					.slice(2)}`,
				items: [
					{
						item_code: item.item_code,
						qty: 1,
						rate: item.rate,
						course: "Main Course",
					},
				],
			};
			const r = await frappe.call({
				method: "rms.api.pos.submit_pos_order",
				args: { order_payload: JSON.stringify(payload) },
			});
			return r.message.order_id;
		},
		{ outlet: OUTLET, item, trial }
	);
}

function percentile(values, p) {
	const sorted = [...values].sort((a, b) => a - b);
	const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
	return sorted[idx];
}

try {
	await login(kds);
	await actor.goto(`${BASE}/app`, { waitUntil: "domcontentloaded" });
	await actor.waitForFunction(() => Boolean(window.frappe?.call), null, { timeout: 30000 });

	await kds.goto(`${BASE}/app/rms-kds`, { waitUntil: "domcontentloaded" });
	await kds.waitForSelector(".rms-kds-react", { timeout: 60000 });
	await selectOutlet(kds);

	await kds.waitForFunction(
		() => {
			const c = window.cur_page?.page?.rms_kds;
			return Boolean(c?.handler && frappe.realtime?.socket?.connected);
		},
		null,
		{ timeout: 30000 }
	);

	const item = await ensureShiftAndItem(actor);
	console.log(`item: ${item.item_name} (${item.item_code})`);

	const durations = [];
	for (let i = 1; i <= TRIALS; i++) {
		const before = await kds.locator(".rms-ticket").count();
		const firedAt = Date.now();
		const order = await submitKitchenOrder(actor, item, i);

		await kds.waitForFunction(
			({ before }) => document.querySelectorAll(".rms-ticket").length > before,
			{ before },
			{ timeout: Math.max(15000, BUDGET_MS * 4) }
		);
		const elapsed = Date.now() - firedAt;
		const state = await kds.evaluate(() => {
			const c = window.cur_page?.page?.rms_kds;
			return {
				connected: Boolean(frappe.realtime?.socket?.connected),
				hasHandler: Boolean(c?.handler),
				lastRealtimeAt: c?.last_realtime_at ? Number(c.last_realtime_at) : null,
				tickets: c?.tickets?.length || 0,
			};
		});

		console.log(
			`trial ${i}: ${order} rendered in ${elapsed}ms ` +
				`(handler=${state.hasHandler}, socket=${state.connected}, tickets=${state.tickets})`
		);

		if (!state.connected || !state.hasHandler) {
			throw new Error("KDS realtime socket or event handler was not active");
		}
		if (!state.lastRealtimeAt || state.lastRealtimeAt < firedAt - 250) {
			throw new Error("KDS updated without recording a realtime event; poll fallback likely won");
		}
		if (elapsed > BUDGET_MS) {
			throw new Error(`KDS realtime exceeded ${BUDGET_MS}ms budget: ${elapsed}ms`);
		}
		durations.push(elapsed);
	}

	await kds.screenshot({ path: `${SHOTS}/kds-realtime-probe.png`, fullPage: false });

	if (errors.length) {
		throw new Error(`browser errors: ${errors.join(" | ").slice(0, 500)}`);
	}

	console.log(
		`\nPASS - KDS realtime p95 ${percentile(durations, 95)}ms ` +
			`across ${durations.length} trial(s), budget ${BUDGET_MS}ms\n`
	);
} finally {
	await browser.close();
}
