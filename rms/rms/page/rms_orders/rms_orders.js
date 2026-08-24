// Copyright (c) 2026, rabiul737@gmail.com and contributors
// For license information, please see license.txt

frappe.provide("rms.orders");

//: Slower than the KDS, faster than the POS chip. Nobody stands at this screen waiting
//: for a number to change — they open it, read it, and act.
const POLL_MS = 15 * 1000;

frappe.pages["rms-orders"].on_page_load = function (wrapper) {
	const page = frappe.ui.make_app_page({
		parent: wrapper,
		title: __("Active Orders"),
		single_column: true,
		// Five status columns need the width, and this is reached from the till rather
		// than browsed to — the same reasoning as the POS and KDS.
		hide_sidebar: true,
	});

	wrapper.rms_orders = new rms.orders.Controller(page);
};

frappe.pages["rms-orders"].on_page_show = function (wrapper) {
	if (wrapper.rms_orders) wrapper.rms_orders.start();
};

frappe.pages["rms-orders"].on_page_hide = function (wrapper) {
	if (wrapper.rms_orders) wrapper.rms_orders.stop();
};

frappe.pages["rms-orders"].on_page_unload = function (wrapper) {
	if (wrapper.rms_orders) wrapper.rms_orders.destroy();
};

/** Every order still in play, with room to show it properly.
 *
 * This lived as a strip across the top of the POS and did not earn its place there: a
 * fifth of the till's vertical budget spent on reference information, next to the one
 * thing a cashier is actually doing. Here it has a whole page, so it can carry the
 * per-type filters and the detail that had to be cut to fit.
 *
 * The POS keeps only the signal — a count chip that links here — which is the part
 * worth interrupting someone mid-order for.
 */
rms.orders.Controller = class RMSOrdersController {
	constructor(page) {
		this.page = page;
		this.outlet = null;
		this.outlets = [];
		this.orders = [];

		this.make_layout();
		this.add_menu_items();
		this.load_outlets();
	}

	make_layout() {
		this.page.main.addClass("rms-orders");
		this.$body = $('<div class="rms-orders-react"></div>').appendTo(this.page.main);

		if (window.rms && rms.orders_ui && rms.orders_ui.mountOrders) {
			this.unmount_react = rms.orders_ui.mountOrders(this.$body[0], this);
			this.react = true;
			return;
		}

		// No legacy fallback here, unlike the POS and floor plan: this page is entirely
		// new, so there is no older renderer to fall back to and nothing is lost by
		// saying so plainly instead of rendering an empty container.
		this.$body.html(
			`<div class="rms-blocker"><h4>${__("Assets not built")}</h4>
			<p>${__("Run bench build --app rms to load this page.")}</p></div>`
		);
	}

	/** The same orders as a sortable, filterable list.
	 *
	 * This board is built to be watched, not worked through: no sorting, no filter by
	 * server, no outstanding total. When the question is "which bills are still open and
	 * who left them that way", the report answers it and carries the same row actions.
	 */
	add_menu_items() {
		this.page.add_menu_item(__("Open as Report"), () => {
			// Set before routing, never after: the router hands `route_options` to the
			// report as it loads, so assigning it afterwards arrives too late and the
			// mandatory outlet filter comes up empty.
			frappe.route_options = { outlet: this.outlet };
			frappe.set_route("query-report", "RMS Active Orders");
		});
	}

	async load_outlets() {
		const outlets = await frappe.db.get_list("RMS Restaurant Outlet", {
			filters: { is_active: 1 },
			fields: ["name", "outlet_name"],
			limit: 100,
		});
		if (!outlets.length) return;

		this.outlets = outlets;

		// Follow the till. Someone arriving here from the POS is asking about the outlet
		// they were just serving, not whichever one sorts first.
		//
		// `frappe.route_options` is a plain object the router hands over once — there is
		// no getter for it, whatever it looks like there should be. Read and cleared here
		// so a later arrival through the sidebar does not silently inherit the outlet
		// from a POS session two navigations ago.
		const wanted = (frappe.route_options || {}).outlet;
		frappe.route_options = null;
		this.outlet = wanted && outlets.some((o) => o.name === wanted) ? wanted : outlets[0].name;

		// React draws the picker inside the board, same as the POS — Frappe's `.page-form`
		// band would put a grey Desk select above a screen that has none.
		this.page.wrapper.find(".page-form").hide();
		this.start();
	}

	set_outlet(outlet) {
		this.outlet = outlet;
		this.refresh();
	}

	async refresh() {
		if (!this.outlet) return;
		try {
			const r = await frappe.call({
				method: "rms.api.pos.get_active_orders",
				args: { outlet: this.outlet, limit: 60 },
				quiet: true,
			});
			this.orders = r.message || [];
			this.push_state();
		} catch (e) {
			// Ambient screen: keep the last list rather than blanking it on a blip.
		}
	}

	push_state() {
		if (!this.onState) return;
		this.onState({
			outlet: this.outlet,
			outlets: this.outlets,
			orders: this.orders,
		});
	}

	open_order(name) {
		frappe.set_route("Form", "RMS Order", name);
	}

	/** Hand a bill to the till to be paid.
	 *
	 * The board is a status screen and deliberately owns no dialogs; the POS has the drawer,
	 * the shift and the tender keypad. Without this an order sent to the kitchen could not
	 * be paid from anywhere, which also wedged shift close.
	 */
	pay_order(name) {
		frappe.route_options = { settle_order: name };
		frappe.set_route("rms-pos");
	}

	split_order(name) {
		frappe.route_options = { split_order: name };
		frappe.set_route("rms-pos");
	}

	/** Send the till to this bill so the next items join it — the second round. */
	add_to_order(name) {
		frappe.route_options = { add_to_order: name };
		frappe.set_route("rms-pos");
	}

	/** Let a guest's scanned order onto the floor.
	 *
	 * The one thing this screen *does* rather than reports. A QR order arrives as a draft
	 * and nothing is cooked until someone here says so, which is the whole point of the
	 * "Awaiting approval" column — so the action belongs on the card being read, not two
	 * navigations away at the till.
	 */
	async accept_order(name) {
		try {
			const r = await frappe.call({
				method: "rms.api.pos.accept_guest_order",
				args: { order: name },
			});
			const m = r.message || {};
			frappe.show_alert({
				message: m.merged_into
					? __("Added to {0}", [m.merged_into])
					: __("Order {0} accepted", [m.order_id || name]),
				indicator: "green",
			});
		} finally {
			// Refresh either way. A throw here is usually "someone else already took it",
			// and leaving a stale card on screen invites a second attempt at the same order.
			this.refresh();
		}
	}

	reject_order(name) {
		frappe.prompt(
			[
				{
					fieldname: "reason",
					fieldtype: "Small Text",
					label: __("Why?"),
					reqd: 1,
					description: __("Recorded on the order. The guest is told to speak to staff."),
				},
			],
			async (values) => {
				try {
					await frappe.call({
						method: "rms.api.pos.reject_guest_order",
						args: { order: name, reason: values.reason },
					});
					frappe.show_alert({ message: __("Order turned down"), indicator: "orange" });
				} finally {
					this.refresh();
				}
			},
			__("Turn down this order?"),
			__("Turn down")
		);
	}

	start() {
		this.stop();
		// Fetch straight away, not only on the next tick. `on_page_show` calls this every
		// time the board is returned to, and without it the screen shows whatever was true
		// when you last left — for up to POLL_MS. Coming back from the till to check
		// whether an order still needs approving is exactly when that is wrong.
		this.refresh();
		this.timer = setInterval(() => this.refresh(), POLL_MS);
		this.subscribe();
	}

	stop() {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
		this.unsubscribe();
	}

	/** Realtime on top of the poll, never instead of it.
	 *
	 * A guest order is the one thing on this board that arrives without a member of staff
	 * doing anything, so waiting up to POLL_MS to find out food is waiting is too slow.
	 * The poll stays because the socket does not connect in every deployment — see
	 * rms/tests/browser/README.md — and a board that only listened would go blind there
	 * with no symptom other than nothing ever appearing.
	 */
	subscribe() {
		this.unsubscribe();
		this.handler = () => this.refresh();
		frappe.realtime.on("rms_guest_order_pending", this.handler);
		frappe.realtime.on("rms_guest_order_resolved", this.handler);
	}

	unsubscribe() {
		if (!this.handler) return;
		frappe.realtime.off("rms_guest_order_pending", this.handler);
		frappe.realtime.off("rms_guest_order_resolved", this.handler);
		this.handler = null;
	}

	destroy() {
		this.stop();
		if (this.unmount_react) {
			this.unmount_react();
			this.unmount_react = null;
		}
	}
};
