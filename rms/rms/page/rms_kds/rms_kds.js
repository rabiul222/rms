// Copyright (c) 2026, rabiul737@gmail.com and contributors
// For license information, please see license.txt

frappe.provide("rms.kds");

frappe.pages["rms-kds"].on_page_load = function (wrapper) {
	const page = frappe.ui.make_app_page({
		parent: wrapper,
		title: __("Kitchen Display"),
		single_column: true,
		hide_sidebar: true,
	});

	wrapper.rms_kds = new rms.kds.Controller(page);
};

frappe.pages["rms-kds"].on_page_show = function (wrapper) {
	if (wrapper.rms_kds) wrapper.rms_kds.start();
};

frappe.pages["rms-kds"].on_page_hide = function (wrapper) {
	if (wrapper.rms_kds) wrapper.rms_kds.stop();
};

frappe.pages["rms-kds"].on_page_unload = function (wrapper) {
	if (wrapper.rms_kds) wrapper.rms_kds.destroy();
};

//: How often the clocks are re-painted from already-loaded data.
const REPAINT_MS = 10 * 1000;

//: Safety-net refetch. Socket.io is the fast path, but a kitchen screen that
//: silently stops receiving tickets when the socket drops is worse than a slow
//: one — orders would simply never be cooked, with nothing on screen to say so.
const POLL_MS = 15 * 1000;

/** Kitchen Display controller.
 *
 * Owns everything with a consequence: outlet/station selection, the polling and
 * realtime subscriptions, ticket transitions, and printing. The React bundle
 * (rms_kds.bundle.jsx) owns the picture and calls back through the methods here —
 * the same contract as the floor plan and the POS. A bundle that never touches
 * frappe.call directly can be redesigned without putting a single ticket at risk.
 */
rms.kds.Controller = class RMSKDSController {
	constructor(page) {
		this.page = page;
		this.outlet = null;
		this.station = null;
		this.outlets = [];
		this.stations = [];
		this.tickets = [];
		this.station_counts = {};
		this.load_failed = false;

		this.make_layout();
		this.load_outlets();
	}

	make_layout() {
		this.page.main.addClass("rms-kds");
		// Render into our own child, never into `main` directly: Frappe prepends
		// the .page-form container (where page.add_field renders) to main, and
		// main.html() would silently detach it.
		this.$body = $('<div class="rms-body"></div>').appendTo(this.page.main);

		if (window.rms && rms.kds_ui && rms.kds_ui.mountKds) {
			this.$react = $('<div class="rms-kds-react"></div>').appendTo(this.$body);
			// The outlet picker lives inside the React toolbar (same as the orders
			// board): Frappe's `.page-form` band would put a grey Desk select above
			// a screen that has none.
			this.page.wrapper.find(".page-form").hide();
			this.unmount_react = rms.kds_ui.mountKds(this.$react[0], this);
			this.react = true;
			return;
		}

		// No legacy fallback: the previous jQuery board is retired rather than kept
		// as a second renderer to drift out of sync. A blocker says what to run
		// instead of drawing a screen that disagrees with the bundle on every
		// control.
		this.$body.html(
			`<div class="rms-blocker"><h4>${__("Assets not built")}</h4>
			<p>${__("Run bench build --app rms to load this page.")}</p></div>`
		);
	}

	/* ------------------------------------------------------------ lifecycle -- */

	start() {
		this.stop();
		this.subscribe();
		// Re-push state so the board's local clocks stay honest between fetches.
		this.repaint = setInterval(() => this.push_state(), REPAINT_MS);
		// Independent safety-net refetch; see POLL_MS.
		this.poll = setInterval(() => this.load_tickets({ silent: true }), POLL_MS);
	}

	stop() {
		if (this.repaint) clearInterval(this.repaint);
		if (this.poll) clearInterval(this.poll);
		this.repaint = null;
		this.poll = null;
		this.unsubscribe();
	}

	destroy() {
		this.stop();
		if (this.unmount_react) {
			this.unmount_react();
			this.unmount_react = null;
		}
	}

	subscribe() {
		this.unsubscribe();
		this.handler = (message) => {
			const data = message && (message.message || message);
			if (data && data.outlet && data.outlet !== this.outlet) return;
			this.last_realtime_at = new Date();
			this.load_tickets();
		};
		frappe.realtime.on("rms_kds_new_order", this.handler);
		frappe.realtime.on("rms_kds_ticket_updated", this.handler);
	}

	unsubscribe() {
		if (!this.handler) return;
		frappe.realtime.off("rms_kds_new_order", this.handler);
		frappe.realtime.off("rms_kds_ticket_updated", this.handler);
		this.handler = null;
	}

	/* --------------------------------------------------------------- loading -- */

	async load_outlets() {
		const outlets = await frappe.db.get_list("RMS Restaurant Outlet", {
			filters: { is_active: 1 },
			fields: ["name", "outlet_name"],
			limit: 100,
		});

		if (!outlets.length) {
			this.$body.html(`<div class="rms-empty">${__("No active outlet.")}</div>`);
			return;
		}

		this.outlets = outlets;
		this.outlet = outlets[0].name;
		await this.select_outlet(this.outlet);
	}

	async select_outlet(outlet) {
		if (!outlet) return;
		this.outlet = outlet;
		this.station = null;

		this.stations = await frappe.db.get_list("RMS KDS Station", {
			filters: { outlet, is_active: 1 },
			fields: ["name", "station_name"],
			limit: 100,
		});

		this.start();
		await this.load_tickets();
	}

	/** Station selection lives here, not in React: the choice changes the API
	 *  query, so the board asks and the controller refetches. */
	set_station(station) {
		this.station = station || null;
		this.load_tickets();
	}

	set_outlet(outlet) {
		this.select_outlet(outlet);
	}

	async load_tickets({ silent = false } = {}) {
		if (!this.outlet) return;

		try {
			const r = await frappe.call({
				method: "rms.api.kds.get_active_tickets",
				args: { outlet: this.outlet, station: this.station },
			});
			this.tickets = r.message || [];
			this.last_loaded = new Date();
			this.load_failed = false;
		} catch (e) {
			// A failed poll must not blank the board: stale tickets beat no tickets.
			this.load_failed = true;
			if (!silent) throw e;
		}

		this.load_station_counts();
		this.push_state();
	}

	/** Per-station live counts from the server's own summary, so the station
	 *  chips stay truthful while a station filter is active — counts computed
	 *  from the fetched tickets would report zero for every filtered-out station. */
	async load_station_counts() {
		try {
			const r = await frappe.call({
				method: "rms.api.kds.get_station_summary",
				args: { outlet: this.outlet },
				quiet: true,
			});
			const summary = r.message || {};
			const counts = {};
			Object.keys(summary).forEach((station) => {
				const s = summary[station];
				counts[station] = (s.Queued || 0) + (s.Preparing || 0) + (s.Ready || 0);
			});
			this.station_counts = counts;
		} catch (e) {
			// Counts are decorative; never fail the board over them.
		}
	}

	/** Everything the board draws, in one snapshot. The connection chip reads
	 *  `connection.state` so a dropped socket looks like what it is, not like a
	 *  quiet service. */
	push_state() {
		if (!this.onState) return;

		const connected = Boolean(frappe.realtime?.socket?.connected);
		this.onState({
			outlet: this.outlet,
			outlets: this.outlets,
			station: this.station,
			stations: this.stations,
			tickets: this.tickets,
			station_counts: this.station_counts,
			connection: {
				state: this.load_failed ? "down" : connected ? "live" : "poll",
				stamp: this.last_loaded || null,
			},
		});
	}

	/* --------------------------------------------------------------- actions -- */

	async move_ticket(ticket, status) {
		try {
			await frappe.call({
				method: "rms.api.kds.update_item_status",
				args: { ticket, status },
			});
		} catch (e) {
			// The server rejects illegal transitions; refetch to resync the board.
		}
		this.load_tickets();
	}

	/** Reprint a chit on the station's own printer, falling back to the browser. */
	async print_chit(ticket) {
		let result = null;
		try {
			const r = await frappe.call({
				method: "rms.api.printing.print_kitchen_ticket",
				args: { ticket },
			});
			result = r.message;
		} catch (e) {
			// Fall through to the browser dialog below.
		}

		if (result && result.printed) {
			frappe.show_alert({ message: __("Chit sent to the printer."), indicator: "green" });
			return;
		}

		if (result && result.error) {
			frappe.show_alert({
				message: __("Station printer unreachable — opening the print dialog instead."),
				indicator: "orange",
			});
		}

		const url = frappe.urllib.get_full_url(
			"/printview?doctype=" +
				encodeURIComponent("RMS KDS Ticket") +
				"&name=" +
				encodeURIComponent(ticket) +
				"&format=" +
				encodeURIComponent("RMS Kitchen Ticket") +
				"&no_letterhead=1&trigger_print=1"
		);
		window.open(url, "_blank", "width=400,height=700");
	}
};
