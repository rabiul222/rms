/**
 * Scenario helpers shared by every section of the catalogue.
 *
 * The governing rule is that **each clip sets up its own state**. Chaining them — open a
 * shift in clip 3 so clip 9 has one — means a single failure silently corrupts every clip
 * after it, and re-recording one action requires re-recording the whole manual. So a clip
 * that needs an unpaid order on a table makes one first, through the same API the screens
 * use, and the recording starts from a known position.
 */
import { OUTLET, BASE } from "./lib.mjs";

/** Some clips (the guest QR page, the login form) run outside the Desk, where there is no
 *  `frappe` to call through. Get onto the Desk before asking it anything. */
export async function ensureDesk(page) {
	const ready = await page
		.evaluate(() => typeof window.frappe !== "undefined")
		.catch(() => false);
	if (ready) return;
	await page.goto(`${BASE}/app`, { waitUntil: "domcontentloaded" });
	await page.waitForFunction(() => typeof window.frappe !== "undefined", { timeout: 30000 });
}

/** Call a whitelisted method from inside the page, with the session already established.
 *
 *  Frappe rejects with an object, not an Error, and the useful part is in
 *  `_server_messages` on the last response — reporting `String(e)` gives `[object Object]`
 *  and costs a full re-run to work out which of fifty clips actually broke. */
export async function api(page, method, args = {}) {
	await ensureDesk(page);
	const res = await page.evaluate(
		async ([m, a]) => {
			const detail = () => {
				const raw =
					(window.frappe &&
						frappe.last_response &&
						frappe.last_response._server_messages) ||
					null;
				if (!raw) return "";
				try {
					return JSON.parse(raw)
						.map((s) => {
							try {
								return JSON.parse(s).message;
							} catch {
								return s;
							}
						})
						.join("; ");
				} catch {
					return String(raw);
				}
			};
			try {
				const r = await frappe.call({ method: m, args: a });
				return { ok: true, message: r.message };
			} catch (e) {
				let msg = (e && (e.message || e.responseText)) || "";
				if (!msg) {
					try {
						msg = JSON.stringify(e).slice(0, 300);
					} catch {
						msg = String(e);
					}
				}
				const server = detail();
				return {
					ok: false,
					error: [msg, server].filter(Boolean).join(" | ") || "unknown",
				};
			}
		},
		[method, args],
	);
	if (!res.ok) throw new Error(`${method}: ${res.error}`);
	return res.message;
}

/** Read documents without a bespoke endpoint for every fixture lookup. */
export async function getList(page, doctype, filters = {}, fields = ["name"], limit = 20) {
	return api(page, "frappe.client.get_list", {
		doctype,
		filters,
		fields,
		limit_page_length: limit,
	});
}

/** The outlet every clip is filmed against, resolved to its real record. */
export async function outletDoc(page) {
	const rows = await getList(
		page,
		"RMS Restaurant Outlet",
		{ name: OUTLET },
		["name", "company"],
		1,
	);
	if (!rows.length) throw new Error(`outlet ${OUTLET} not found — run rms.tests.seed_demo.seed`);
	return rows[0];
}

/** The recording user's open session at this outlet, or null.
 *
 *  `rms.api.pos.get_active_shift` looks like the obvious call and is **not whitelisted** —
 *  it is an internal helper, so calling it over `frappe.call` fails on permissions and
 *  takes every clip that needs a shift down with it. Read the DocType instead. */
export async function openShift(page) {
	const rows = await api(page, "frappe.client.get_list", {
		doctype: "RMS POS Shift Session",
		filters: {
			outlet: OUTLET,
			user: await page.evaluate(() => frappe.session.user),
			status: "Open",
			docstatus: 1,
		},
		fields: ["name"],
		limit_page_length: 1,
	});
	return rows && rows.length ? rows[0].name : null;
}

/** Guarantee an open shift for the recording user, since most of the POS is inert without
 *  one — the Pay and Send to Kitchen buttons are disabled and every clip would show a
 *  dead screen. Returns the session name. */
export async function ensureShift(page) {
	const open = await openShift(page);
	if (open) return open;
	const res = await api(page, "rms.api.shift.open_shift", {
		outlet: OUTLET,
		opening_float_cash: 5000,
	});
	return res && (res.name || res.shift);
}

/** Settle every open bill at the outlet, in cash, for the full amount.
 *
 *  Needed because a shift refuses to close while anything is unsettled — which is correct
 *  product behaviour and the reason the *Close a shift* clip cannot simply be filmed on a
 *  busy demo site. Nothing else in the manual depends on these particular bills. */
export async function settleOpenOrders(page) {
	const open = await getList(
		page,
		"RMS Order",
		{ outlet: OUTLET, docstatus: 1, sales_invoice: ["in", ["", null]] },
		["name"],
		100,
	);
	for (const row of open) {
		try {
			const bill = await api(page, "rms.api.pos.get_order_for_payment", { order: row.name });
			//: get_total_payable adds the tip, so tendering the grand total alone fails on
			//  exactly the orders that drew one.
			const due = Number(bill.total_payable ?? bill.grand_total) || 0;
			if (due <= 0) continue;
			await api(page, "rms.api.pos.settle_order", {
				order: row.name,
				payments: [{ mode_of_payment: "Cash", amount: due }],
			});
		} catch {
			/* a bill that will not settle is not worth failing the recording over */
		}
	}
}

/** Close whatever shift is open, so a clip that documents opening one has something to do. */
export async function ensureNoShift(page) {
	const open = await openShift(page);
	if (!open) return;
	await settleOpenOrders(page);
	await api(page, "rms.api.shift.close_shift", {
		shift: open,
		counted_cash: 5000,
		closing_notes: "Closed by the manual recorder",
	}).catch(() => {});
}

/** A free table on the floor, for clips that need one to seat.
 *
 *  Self-healing on purpose. A full recording run seats a dozen tables and never gets up
 *  from any of them, so the floor fills and every later clip fails on a state the recorder
 *  itself created — which looks like a product bug and is not one. Settling the open bills
 *  releases the tables (`_release_table_after_payment`), so try that once before giving up. */
export async function freeTable(page) {
	const find = () =>
		getList(
			page,
			"RMS Dining Table",
			{ outlet: OUTLET, status: "Available" },
			["name", "table_number"],
			1,
		);

	let rows = await find();
	if (rows.length) return rows[0];

	await settleOpenOrders(page);
	rows = await find();
	if (rows.length) return rows[0];

	//: A paid table goes to **Dirty**, not Available — it still has to be bussed. Settling
	//  alone therefore never refills the floor, which is why the first attempt at this
	//  self-heal looked like it had done nothing. Clear them down the same way a waiter
	//  does with "Mark Available".
	const soiled = await getList(
		page,
		"RMS Dining Table",
		{ outlet: OUTLET, status: ["in", ["Dirty", "Billed"]] },
		["name"],
		20,
	);
	for (const t of soiled) {
		await api(page, "rms.api.table.update_table_status", {
			table: t.name,
			status: "Available",
		}).catch(() => {});
	}

	rows = await find();
	if (rows.length) return rows[0];

	throw new Error("no free table, even after bussing — run rms.setup.demo_data.reseed_service");
}

/** Menu items with a picture, so the grid in a clip does not read as placeholder squares.
 *  The `_RMS Test *` fixtures have no image; the demo menu does. */
export async function photogenicItems(page, n = 3) {
	const rows = await api(page, "frappe.client.get_list", {
		doctype: "Item",
		filters: { disabled: 0, is_sales_item: 1, image: ["!=", ""] },
		fields: ["name", "item_name"],
		limit_page_length: 60,
	});
	const picks = rows.filter((r) => !r.item_name.startsWith("_RMS")).slice(0, n);
	if (picks.length < n)
		throw new Error("not enough photographed menu items — run demo_data.seed");
	return picks;
}

/** Build a real, unpaid, kitchen-fired order so payment clips open on a live bill.
 *  Goes through `submit_pos_order`, the published contract, rather than writing DocTypes —
 *  a bill assembled any other way is not the bill a cashier sees. */
export async function makeOrder(page, { items, table, orderType = "Dine-In", guests = 2 } = {}) {
	await ensureShift(page);
	const picks = items || (await photogenicItems(page, 3));
	const seat = table === null ? null : table || (await freeTable(page));
	const payload = {
		outlet: OUTLET,
		order_type: orderType,
		//: **The payload key is `table`, not `dining_table`.** The DocType field was renamed
		//  to `dining_table` (a Link fieldname may not begin with "tab"), but the wire
		//  contract kept the old name — `build_order` reads `data.get("table")`. Sending
		//  `dining_table` is silently ignored and every Dine-In order then dies on
		//  "Table is required for a Dine-In order", which names the field it did not read.
		table: seat ? seat.name : null,
		guest_count: guests,
		idempotency_key: `manual-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
		items: picks.map((p, i) => ({ item_code: p.name, qty: i === 0 ? 2 : 1 })),
	};
	if (!seat) delete payload.table;
	const res = await api(page, "rms.api.pos.submit_pos_order", { order_payload: payload });
	return res;
}

/** Narrow a locator to what is actually on screen.
 *
 *  `count()` counts hidden nodes too, so `if (await x.count())` is not the guard it looks
 *  like — Frappe keeps dropdown items and dismissed dialogs in the DOM. Use these instead
 *  of `.first()` on any selector that could match hidden chrome. */
export const seen = (locator) => locator.filter({ visible: true });
export const isSeen = async (locator) =>
	(await seen(locator)
		.count()
		.catch(() => 0)) > 0;

/** Frappe renders dialogs asynchronously; wait for the one carrying `title`. */
export function dialog(page, title) {
	return page.locator(".modal.show", { hasText: title }).last();
}

export async function waitDialog(page, title, timeout = 20000) {
	const d = dialog(page, title);
	await d.waitFor({ state: "visible", timeout });
	await page.waitForTimeout(450);
	return d;
}

/** Dismiss whatever modal is open. Never press Enter in a Frappe dialog field — it is
 *  bound to the primary action and submits early (see the browser suite's README). */
export async function closeDialog(page) {
	const btn = page.locator(".modal.show .btn-modal-close, .modal.show button.close").last();
	if (await btn.count().catch(() => 0)) await btn.click().catch(() => {});
	await page.waitForTimeout(500);
}
