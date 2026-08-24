// Copyright (c) 2026, rabiul737@gmail.com and contributors
// For license information, please see license.txt

frappe.provide("rms.pos");

//: Orders taken while the network was down, waiting to be replayed. Kept in
//: localStorage rather than memory because the terminal is the only copy: a browser
//: crash or an accidental reload mid-service must not lose a paid sale.
const OUTBOX_KEY = "rms_pos_outbox";

//: How often a terminal with a backlog retries on its own. The `online` event covers
//: the common case; this covers the one it misses — a network that is technically up
//: but cannot reach the server (captive portal, DNS, server restart).
const FLUSH_MS = 20 * 1000;

//: How often the strip of live orders refreshes. Deliberately slow: orders age in
//: minutes, and this runs on the same server that is settling invoices mid-service.
const ORDER_POLL_MS = 30 * 1000;

frappe.pages["rms-pos"].on_page_load = function (wrapper) {
	const page = frappe.ui.make_app_page({
		parent: wrapper,
		title: __("RMS POS"),
		single_column: true,
		hide_sidebar: true,
	});

	wrapper.rms_pos = new rms.pos.Controller(page);
};

frappe.pages["rms-pos"].on_page_show = function (wrapper) {
	if (!wrapper.rms_pos) return;
	wrapper.rms_pos.refresh_shift();
	// Coming back to the page is the natural moment to drain a backlog.
	wrapper.rms_pos.flush_outbox();
	// The floor plan and the orders board send bills here rather than opening a payment
	// dialog of their own — the till is where the drawer, the shift and the keypad are.
	wrapper.rms_pos.consume_route_options();
};

frappe.pages["rms-pos"].on_page_hide = function (wrapper) {
	if (wrapper.rms_pos) wrapper.rms_pos.teardown_offline();
};

// Desk caches page wrappers, so a React root left mounted here survives navigation and
// leaks one more on every return to the till.
frappe.pages["rms-pos"].on_page_unload = function (wrapper) {
	if (wrapper.rms_pos) wrapper.rms_pos.destroy();
};

rms.pos.Controller = class RMSPOSController {
	constructor(page) {
		this.page = page;
		this.outlet = null;
		this.data = null;
		this.cart = [];
		this.order_type = "Dine-In";
		this.table = null;
		this.active_group = null;
		this.search_term = "";
		//: Covers. Defaults to 2 because that is the commonest table and a default of 0
		//: gets sent as 0 — an unset cover count silently poisons average-spend reporting
		//: more thoroughly than a slightly wrong one.
		this.guest_count = 2;
		//: Orders still in play at this outlet, for the strip above the menu.
		this.active_orders = [];
		//: Set while the cart is a *round being added* to an order that is already open,
		//: rather than a new order. Holds that order as `get_order_for_payment` returns it.
		this.adding_to = null;
		//: One key per round, so a double-tapped Send to Kitchen cannot bill it twice.
		this.round_key = null;

		this.make_layout();
		this.setup_offline();
		this.load_outlets();
	}

	// ------------------------------------------------------------- scaffold ---

	make_layout() {
		this.page.main.addClass("rms-pos");
		// Render into our own child, never into `main` directly: Frappe prepends
		// the .page-form container (where page.add_field renders) to main, and
		// main.html() would silently detach it along with the outlet picker.
		this.$body = $('<div class="rms-body"></div>').appendTo(this.page.main);

		// React owns the screen when its bundle is present; the Desk page keeps the
		// outlet picker, the dialogs, the shift and the outbox either way. The vanilla
		// markup below stays as the fallback so a build that failed to ship the bundle
		// leaves a working till rather than a blank one — but silence there is its own
		// hazard (it looks fine and is a version behind), so the browser suite asserts
		// on `.rms-pos-react`, and the console says which renderer ran.
		if (window.rms && rms.pos_ui && rms.pos_ui.mountPos) {
			this.$react = $('<div class="rms-pos-react"></div>').appendTo(this.$body);
			this.unmount_react = rms.pos_ui.mountPos(this.$react[0], this);
			this.react = true;
			// Deliberately no bind_events(): those are delegated jQuery handlers on the
			// same selectors React already wires. Binding both makes every tap on a menu
			// tile add the item twice.
			return;
		}

		console.warn("[rms] POS React bundle missing — falling back to the legacy renderer.");
		// Everything the old till needs is styled under `.rms-pos-legacy` in rms.css. The
		// two renderers share class names as test hooks but not a layout, so the legacy
		// rules are scoped rather than deleted — without the scope they would land on the
		// React tree and fight Tailwind for every border and padding.
		this.$body.addClass("rms-pos-legacy").html(`
			<div class="rms-pos-shell">
				<div class="rms-pos-left">
					<div class="rms-pos-toolbar">
						<div class="rms-order-types"></div>
						<div class="rms-table-slot"></div>
						<div class="rms-net-slot"></div>
					</div>
					<div class="rms-pos-search">
						<input type="text" class="form-control rms-item-search"
							placeholder="${__("Search menu…")}">
					</div>
					<div class="rms-group-bar"></div>
					<div class="rms-item-grid"></div>
				</div>
				<div class="rms-pos-right">
					<div class="rms-cart-header">
						<span class="rms-cart-title">${__("Order")}</span>
						<button class="btn btn-xs btn-default rms-clear-cart">${__("Clear")}</button>
					</div>
					<div class="rms-guest-bar"></div>
					<div class="rms-cart-lines"></div>
					<div class="rms-cart-totals"></div>
					<div class="rms-cart-actions">
						<button class="btn btn-default btn-block rms-send-kitchen" disabled>
							${__("Send to Kitchen")}
						</button>
						<button class="btn btn-primary btn-block rms-pay" disabled>
							${__("Pay")}
						</button>
					</div>
				</div>
			</div>
		`);

		this.$left = this.page.main.find(".rms-pos-left");
		this.$grid = this.page.main.find(".rms-item-grid");
		this.$groups = this.page.main.find(".rms-group-bar");
		this.$lines = this.page.main.find(".rms-cart-lines");
		this.$totals = this.page.main.find(".rms-cart-totals");
		this.$guest = this.page.main.find(".rms-guest-bar");
		this.$types = this.page.main.find(".rms-order-types");
		this.$table_slot = this.page.main.find(".rms-table-slot");

		this.bind_events();
	}

	bind_events() {
		const me = this;

		this.page.main.on("input", ".rms-item-search", (e) => {
			this.search_term = (e.target.value || "").toLowerCase();
			this.render_items();
		});

		this.page.main.on("click", ".rms-item-card", function () {
			me.add_to_cart($(this).data("item"));
		});

		this.page.main.on("click", ".rms-group-chip", function () {
			me.active_group = $(this).data("group") || null;
			me.render_groups();
			me.render_items();
		});

		this.page.main.on("click", ".rms-order-type", function () {
			me.order_type = $(this).data("type");
			if (me.order_type !== "Dine-In") me.table = null;
			me.render_order_types();
			me.render_table_slot();
			me.render_totals();
		});

		this.page.main.on("click", ".rms-qty-up", function (e) {
			e.stopPropagation();
			me.change_qty($(this).closest(".rms-cart-line").data("idx"), 1);
		});

		this.page.main.on("click", ".rms-qty-down", function (e) {
			e.stopPropagation();
			me.change_qty($(this).closest(".rms-cart-line").data("idx"), -1);
		});

		this.page.main.on("click", ".rms-line-remove", function (e) {
			e.stopPropagation();
			me.remove_line($(this).closest(".rms-cart-line").data("idx"));
		});

		this.page.main.on("click", ".rms-cart-line", function () {
			me.open_line_dialog($(this).data("idx"));
		});

		this.page.main.on("click", ".rms-clear-cart", () => this.clear_cart());
		this.page.main.on("click", ".rms-send-kitchen", () => this.send_to_kitchen());
		this.page.main.on("click", ".rms-pay", () => this.open_payment_dialog());
		this.page.main.on("click", ".rms-net-chip", () => this.flush_outbox({ manual: true }));
		this.page.main.on("click", ".rms-pick-table", () => this.open_table_picker());
		this.page.main.on("click", ".rms-pick-guest", () => this.open_guest_dialog());
		this.page.main.on("click", ".rms-clear-guest", (e) => {
			e.stopPropagation();
			this.set_customer(null);
		});
	}

	// -------------------------------------------------------------- offline ---

	/** Start watching connectivity and drain anything left over from last session.
	 *
	 * A terminal that was closed with a backlog must sync on next open without anyone
	 * remembering to press a button — the person who took those orders may be off shift.
	 */
	setup_offline() {
		this.on_online = () => this.flush_outbox();
		this.on_offline = () => this.render_net();
		window.addEventListener("online", this.on_online);
		window.addEventListener("offline", this.on_offline);

		this.flush_timer = setInterval(() => {
			if (this.outbox().length) this.flush_outbox();
		}, FLUSH_MS);

		this.render_net();
		this.flush_outbox();
	}

	teardown_offline() {
		window.removeEventListener("online", this.on_online);
		window.removeEventListener("offline", this.on_offline);
		if (this.flush_timer) clearInterval(this.flush_timer);
	}

	outbox() {
		try {
			return JSON.parse(localStorage.getItem(OUTBOX_KEY) || "[]");
		} catch (e) {
			// Corrupt storage must not brick the till; losing the queue is bad, but a
			// POS that will not open is worse.
			return [];
		}
	}

	save_outbox(queue) {
		localStorage.setItem(OUTBOX_KEY, JSON.stringify(queue));
		this.render_net();
	}

	/** Is this a "the server is unreachable" failure, or a real rejection?
	 *
	 * The distinction matters: a network failure means queue and retry, but a validation
	 * error means the order is wrong and retrying forever would hide it. frappe.call
	 * surfaces transport failures with no HTTP status.
	 */
	is_offline_error(err) {
		if (!navigator.onLine) return true;
		const status = err?.status ?? err?.xhr?.status ?? err?.responseJSON?.status;
		return status === 0 || status === undefined || status === 502 || status === 504;
	}

	enqueue(payload, meta) {
		const queue = this.outbox();
		queue.push({ ...meta, payload, queued_at: frappe.datetime.now_datetime(), attempts: 0 });
		this.save_outbox(queue);
	}

	/** Replay the backlog. Safe to call at any time — the server is idempotent on
	 *  `idempotency_key`, so a double flush cannot double-charge. */
	async flush_outbox({ manual = false } = {}) {
		const queue = this.outbox();
		if (!queue.length) {
			if (manual) frappe.show_alert({ message: __("Nothing to sync."), indicator: "blue" });
			this.render_net();
			return;
		}

		if (this.flushing) return;
		this.flushing = true;

		try {
			const r = await frappe.call({
				method: "rms.api.pos.sync_offline_orders",
				args: { orders: JSON.stringify(queue.map((e) => e.payload)) },
			});

			const results = (r.message && r.message.synced) || [];
			const failed = new Map();
			results.forEach((res) => {
				if (res.status === "error") failed.set(res.idempotency_key, res.error);
			});

			// Keep only what actually failed, and remember why, so a stuck order is
			// visible rather than silently retried forever.
			const remaining = queue
				.filter((e) => failed.has(e.payload.idempotency_key))
				.map((e) => ({
					...e,
					attempts: (e.attempts || 0) + 1,
					last_error: failed.get(e.payload.idempotency_key),
				}));

			this.save_outbox(remaining);

			const synced = results.length - remaining.length;
			if (synced > 0) {
				// Every guest who paid offline holds a provisional slip with no invoice
				// number on it. Now that the orders have posted, the real receipts exist —
				// offer them rather than making the cashier hunt each order down by hand.
				const posted = results.filter((res) => res.status !== "error" && res.order_id);
				frappe.show_alert({
					message: __("{0} offline order(s) synced.", [synced]),
					indicator: "green",
				});
				if (posted.length) this.offer_synced_receipts(posted);
			}
			if (remaining.length) {
				frappe.show_alert({
					message: __("{0} order(s) could not sync. Tap the status chip for detail.", [
						remaining.length,
					]),
					indicator: "red",
				});
			}
		} catch (e) {
			if (!this.is_offline_error(e) && manual) {
				frappe.msgprint({
					title: __("Sync Failed"),
					indicator: "red",
					message: String(e),
				});
			}
		} finally {
			this.flushing = false;
			this.render_net();
		}
	}

	/** Offer the real receipt for orders that just replayed out of the outbox.
	 *
	 * Closes the loop the provisional slip opens: that slip says an invoice follows, and
	 * this is where it does. Rendered as a list rather than printed automatically, because
	 * a backlog can be a dozen orders and nobody wants twelve sheets fired at a printer
	 * unattended — the cashier prints the ones a guest is still waiting on.
	 */
	offer_synced_receipts(posted) {
		const rows = posted
			.map(
				(r) =>
					`<tr><td>${frappe.utils.escape_html(r.order_id)}</td>` +
					`<td>${frappe.utils.escape_html(r.invoice_id || "")}</td>` +
					`<td class="text-right"><button class="btn btn-xs btn-default rms-print-synced" ` +
					`data-order="${frappe.utils.escape_html(r.order_id)}">${__(
						"Print"
					)}</button></td></tr>`
			)
			.join("");

		const d = new frappe.ui.Dialog({
			title: __("Offline Orders Synced"),
			fields: [
				{
					fieldtype: "HTML",
					fieldname: "list",
					options:
						`<p>${__(
							"These were taken offline and have now posted. Guests holding a provisional slip can be given the full invoice."
						)}</p>` +
						`<table class="table table-bordered rms-synced-receipts"><thead><tr>` +
						`<th>${__("Order")}</th><th>${__("Invoice")}</th><th></th>` +
						`</tr></thead><tbody>${rows}</tbody></table>`,
				},
			],
		});

		d.$wrapper.on("click", ".rms-print-synced", (e) => {
			this.print_receipt($(e.currentTarget).data("order"));
		});
		d.show();
	}

	/** What the connectivity chip should say, or null when there is nothing to say.
	 *
	 * Null is the normal case and is meant to render nothing at all: a permanent green
	 * "online" badge is noise, and noise is what stops anyone noticing the red one. */
	net_chip() {
		const queued = this.outbox();
		const offline = !navigator.onLine;

		let label;
		if (offline && queued.length) label = __("Offline · {0} queued", [queued.length]);
		else if (offline) label = __("Offline");
		else if (queued.length) label = __("{0} queued · tap to sync", [queued.length]);
		else return null;

		const stuck = queued.filter((e) => (e.attempts || 0) > 0);
		return {
			label,
			offline,
			title: stuck.length
				? __("{0} order(s) failed to sync: {1}", [stuck.length, stuck[0].last_error || ""])
				: __("Orders taken offline are stored on this terminal until they sync."),
		};
	}

	render_net() {
		if (this.react) return this.push_state();

		const chip = this.net_chip();
		const $slot = this.page.main.find(".rms-net-slot");
		if (!chip) return $slot.empty();

		$slot.html(
			`<button class="btn btn-xs rms-net-chip ${
				chip.offline ? "rms-net-offline" : "rms-net-pending"
			}" title="${frappe.utils.escape_html(chip.title)}">${chip.label}</button>`
		);
	}

	// --------------------------------------------------------------- guest ---

	/** Attach a guest to the order so loyalty points can be earned and spent.
	 *
	 * Optional by design: a walk-in must never be blocked from paying because nobody
	 * asked for their phone number.
	 */
	open_guest_dialog() {
		const d = new frappe.ui.Dialog({
			title: __("Guest"),
			fields: [
				{
					fieldname: "customer",
					label: __("Customer"),
					fieldtype: "Link",
					options: "Customer",
					default: this.customer || "",
				},
				{ fieldtype: "HTML", fieldname: "loyalty_info" },
			],
			primary_action_label: __("Attach"),
			primary_action: (values) => {
				d.hide();
				this.set_customer(values.customer || null);
			},
		});

		// Show the balance while the cashier is still choosing, not after.
		d.fields_dict.customer.$input?.on("change", async () => {
			const customer = d.get_value("customer");
			const html = customer ? await this.loyalty_summary_html(customer) : "";
			d.fields_dict.loyalty_info.$wrapper.html(html);
		});

		d.show();
	}

	async loyalty_summary_html(customer) {
		const balance = await this.fetch_loyalty(customer);
		if (!balance || !balance.enrolled) {
			return `<div class="rms-loyalty-none">${__(
				"Not enrolled in a loyalty program."
			)}</div>`;
		}

		return `<div class="rms-loyalty-info">
			<b>${balance.loyalty_points}</b> ${__("points")}
			${balance.tier_name ? `· ${frappe.utils.escape_html(balance.tier_name)}` : ""}
			<small>${__("worth {0}", [format_currency(balance.points_value)])}</small>
		</div>`;
	}

	async fetch_loyalty(customer, payable = 0) {
		if (!customer || !this.data?.outlet?.company) return null;

		try {
			const r = await frappe.call({
				method: "rms.api.loyalty.get_customer_loyalty",
				args: { customer, company: this.data.outlet.company, payable },
			});
			return r.message;
		} catch (e) {
			// Loyalty is a bonus, never a blocker: a lookup failure must not stop a sale.
			return null;
		}
	}

	async set_customer(customer) {
		this.customer = customer || null;
		this.loyalty = this.customer ? await this.fetch_loyalty(this.customer) : null;
		this.render_guest();
	}

	render_guest() {
		if (this.react) return this.push_state();

		if (!this.customer) {
			this.$guest.html(
				`<button class="btn btn-xs btn-default rms-pick-guest">${__("Add Guest")}</button>`
			);
			return;
		}

		const points =
			this.loyalty && this.loyalty.enrolled
				? `<span class="rms-loyalty-chip">${this.loyalty.loyalty_points} ${__(
						"pts"
				  )}</span>`
				: "";

		this.$guest.html(`
			<button class="btn btn-xs btn-default rms-pick-guest">
				${frappe.utils.escape_html(this.customer)}
			</button>
			${points}
			<button class="btn btn-xs btn-default rms-clear-guest" title="${__(
				"Remove guest"
			)}">&times;</button>
		`);
	}

	// ----------------------------------------------------------- bootstrap ---

	async load_outlets() {
		const outlets = await frappe.db.get_list("RMS Restaurant Outlet", {
			filters: { is_active: 1 },
			fields: ["name", "outlet_name"],
			limit: 100,
		});

		if (!outlets.length) {
			this.show_blocker(
				__("No active outlet found."),
				__("Create an RMS Restaurant Outlet before using the POS."),
				() => frappe.set_route("List", "RMS Restaurant Outlet"),
				__("Create Outlet")
			);
			return;
		}

		this.outlets = outlets;

		// React draws its own picker, styled like the rest of the toolbar and sharing
		// its row. Frappe's `page.add_field` renders into `.page-form`, which is a
		// full 54px band of Desk chrome carrying one grey select — on the screen where
		// vertical space is scarcest, and looking nothing like anything around it.
		//
		// It keeps `data-fieldname="outlet"`, because that selector is how the browser
		// suite picks an outlet on every page. Only one of the two may exist at a time
		// or the locator matches twice, which is why the Desk field is not created here
		// rather than merely hidden.
		if (this.react) {
			this.page.wrapper.find(".page-form").hide();
			// The outlet is named in React's own context band, at title weight, whether
			// or not there is a second one to switch to — so it is not also written into
			// the Desk page title. One outlet is not a choice and gets no dropdown, but
			// it is still the thing every price on the screen depends on, and a cashier
			// should not have to read the browser chrome to know which till they are on.
			this.select_outlet(outlets[0].name);
			return;
		}

		this.outlet_field = this.page.add_field({
			fieldname: "outlet",
			label: __("Outlet"),
			fieldtype: "Select",
			options: outlets.map((o) => ({ label: o.outlet_name, value: o.name })),
			change: () => this.select_outlet(this.outlet_field.get_value()),
		});

		this.outlet_field.set_value(outlets[0].name);
	}

	async select_outlet(outlet) {
		if (!outlet) return;
		this.outlet = outlet;
		this.cart = [];

		frappe.dom.freeze(__("Loading menu…"));
		try {
			const r = await frappe.call({
				method: "rms.api.pos.get_pos_init_data",
				args: { outlet },
			});
			this.data = r.message;
		} finally {
			frappe.dom.unfreeze();
		}

		this.active_group = null;
		this.render_all();
		this.refresh_shift();
		this.refresh_clock_status();
		this.load_active_orders();
		this.start_order_poll();
	}

	async refresh_clock_status() {
		const r = await frappe.call({
			method: "rms.api.staff.get_my_status",
			args: { outlet: this.outlet },
		});
		this.clocked_in = r.message.clocked_in;

		this.page.clear_menu();
		this.page.add_menu_item(this.clocked_in ? __("Clock Out") : __("Clock In"), () =>
			this.toggle_clock()
		);
		this.page.add_menu_item(__("Who's On Duty"), () => this.show_on_duty());
		// Which tables are running, and what is on them. The Floor Plan already answers
		// that — free/occupied/reserved counts above a live room — so this routes there
		// rather than growing a second table view inside the till. A tab strip on the POS
		// would have cost another band of vertical space to duplicate a whole page.
		this.page.add_menu_item(__("Active Tables"), () => frappe.set_route("rms-floor"));
		this.page.add_menu_item(__("Active Orders"), () => this.open_orders_board());
	}

	toggle_clock() {
		if (this.clocked_in) {
			frappe.confirm(__("Clock out now?"), async () => {
				const r = await frappe.call({
					method: "rms.api.staff.clock_out",
					args: { outlet: this.outlet },
					freeze: true,
				});
				frappe.msgprint({
					title: __("Clocked Out"),
					indicator: "green",
					message: __("{0} hours worked.", [r.message.hours_worked]),
				});
				this.refresh_clock_status();
			});
			return;
		}

		const d = new frappe.ui.Dialog({
			title: __("Clock In"),
			fields: [
				{
					fieldname: "staff_role",
					label: __("Role"),
					fieldtype: "Select",
					options: ["Server", "Cashier", "Chef", "Kitchen", "Host", "Runner", "Manager"],
					default: "Server",
					reqd: 1,
				},
				{ fieldname: "hourly_rate", label: __("Hourly Rate"), fieldtype: "Currency" },
			],
			primary_action_label: __("Clock In"),
			primary_action: async (values) => {
				d.hide();
				await frappe.call({
					method: "rms.api.staff.clock_in",
					args: Object.assign({ outlet: this.outlet }, values),
					freeze: true,
				});
				frappe.show_alert({ message: __("Clocked in"), indicator: "green" });
				this.refresh_clock_status();
			},
		});
		d.show();
	}

	async show_on_duty() {
		const r = await frappe.call({
			method: "rms.api.staff.get_on_duty",
			args: { outlet: this.outlet },
			freeze: true,
		});

		const staff = r.message || [];
		const rows = staff.length
			? staff
					.map(
						(s) =>
							`<tr><td>${frappe.utils.escape_html(s.user)}</td>
							<td>${__(s.staff_role || "")}</td>
							<td>${frappe.datetime.str_to_user(s.clock_in)}</td>
							<td class="text-right">${s.hours_so_far}h</td></tr>`
					)
					.join("")
			: `<tr><td colspan="4" class="text-muted text-center">${__(
					"Nobody clocked in."
			  )}</td></tr>`;

		frappe.msgprint({
			title: __("On Duty"),
			message: `<table class="table table-condensed">
				<thead><tr><th>${__("User")}</th><th>${__("Role")}</th>
				<th>${__("Since")}</th><th class="text-right">${__("Hours")}</th></tr></thead>
				<tbody>${rows}</tbody></table>`,
		});
	}

	refresh_shift() {
		if (!this.data) return;

		const shift = this.data.active_shift;
		this.page.clear_primary_action();
		this.page.clear_secondary_action();

		if (shift) {
			this.page.set_indicator(__("Shift {0}", [shift.name]), "green");
			this.page.set_secondary_action(__("Close Shift"), () => this.close_shift());
		} else {
			this.page.set_indicator(__("No open shift"), "red");
			this.page.set_primary_action(__("Open Shift"), () => this.open_shift());
		}

		this.render_totals();
	}

	// --------------------------------------------------------------- shift ---

	open_shift() {
		const d = new frappe.ui.Dialog({
			title: __("Open Shift"),
			fields: [
				{
					fieldname: "opening_float_cash",
					label: __("Opening Float Cash"),
					fieldtype: "Currency",
					reqd: 1,
					default: 0,
				},
			],
			primary_action_label: __("Open"),
			primary_action: async (values) => {
				d.hide();
				const r = await frappe.call({
					method: "rms.api.shift.open_shift",
					args: { outlet: this.outlet, opening_float_cash: values.opening_float_cash },
					freeze: true,
				});
				this.data.active_shift = {
					name: r.message.shift,
					opening_float_cash: r.message.opening_float_cash,
					opening_time: r.message.opening_time,
				};
				frappe.show_alert({
					message: __("Shift {0} opened", [r.message.shift]),
					indicator: "green",
				});
				this.refresh_shift();
			},
		});
		d.show();
	}

	async close_shift() {
		const shift = this.data.active_shift;
		const report = await frappe.call({
			method: "rms.api.shift.get_shift_report",
			args: { shift: shift.name },
			freeze: true,
		});
		const summary = report.message;

		const tender_rows = Object.entries(summary.tenders || {});
		const fields = [
			{
				fieldtype: "HTML",
				options: `
					<div class="rms-zreport">
						<div><span>${__("Orders")}</span><b>${summary.order_count}</b></div>
						<div><span>${__("Total Sales")}</span><b>${format_currency(summary.total_sales)}</b></div>
						<div><span>${__("Opening Float")}</span><b>${format_currency(summary.opening_float_cash)}</b></div>
						<div><span>${__("Expected Cash")}</span><b>${format_currency(summary.expected_cash)}</b></div>
					</div>`,
			},
			{
				fieldname: "counted_cash",
				label: __("Counted Cash"),
				fieldtype: "Currency",
				reqd: 1,
				default: summary.expected_cash,
			},
		];

		tender_rows.forEach(([mode, amount]) => {
			fields.push({
				fieldname: `mode_${frappe.scrub(mode)}`,
				label: __("{0} counted", [mode]),
				fieldtype: "Currency",
				default: amount,
			});
		});

		fields.push({ fieldname: "closing_notes", label: __("Notes"), fieldtype: "Small Text" });

		const d = new frappe.ui.Dialog({
			title: __("Close Shift — Z Report"),
			fields,
			primary_action_label: __("Close Shift"),
			primary_action: async (values) => {
				const payment_counts = {};
				tender_rows.forEach(([mode]) => {
					payment_counts[mode] = values[`mode_${frappe.scrub(mode)}`] || 0;
				});

				d.hide();
				const r = await frappe.call({
					method: "rms.api.shift.close_shift",
					args: {
						shift: shift.name,
						counted_cash: values.counted_cash,
						payment_counts: payment_counts,
						closing_notes: values.closing_notes,
					},
					freeze: true,
				});

				const variance = r.message.cash_variance;
				frappe.msgprint({
					title: __("Shift Closed"),
					indicator: variance === 0 ? "green" : "orange",
					message: __("Cash variance: {0}", [format_currency(variance)]),
				});

				this.data.active_shift = null;
				this.refresh_shift();
			},
		});
		d.show();
	}

	// -------------------------------------------------------------- render ---

	/** Hand React a snapshot of everything it draws.
	 *
	 * A snapshot rather than the controller itself: React must not be able to reach in
	 * and mutate the cart, because the cart is what gets posted. Every field here is
	 * either already derived by a method below or a plain copy, so there is one
	 * definition of the totals and the button rules, shared with the legacy renderer.
	 */
	push_state() {
		if (!this.onState) return;

		const net = this.cart_total();
		const outlet = (this.data && this.data.outlet) || {};
		const service = outlet.apply_service_charge
			? (net * (outlet.service_charge_percentage || 0)) / 100
			: 0;

		this.onState({
			data: this.data || { items: [], item_groups: [] },
			cart: this.cart,
			order_type: this.order_type,
			table: this.table,
			table_label: this.table ? this.table_label(this.table) : null,
			customer: this.customer || null,
			loyalty: this.loyalty || null,
			outlets: this.outlets || [],
			outlet_name: this.outlet,
			// Set only while extending an open bill. The cart holds the new round; these are
			// the lines already with the kitchen, shown read-only so the two never blur.
			adding_to: this.adding_to
				? {
						name: this.adding_to.name,
						table_label: this.adding_to.dining_table
							? this.table_label(this.adding_to.dining_table)
							: null,
						sent_lines: this.sent_lines(),
						sent_total: this.sent_total(),
				  }
				: null,
			active_count: this.active_orders.length,
			ready_count: this.active_orders.filter((o) => o.status === "Ready").length,
			// Guests scanning the table code cannot be seen from the till otherwise, and
			// nothing is cooked until someone accepts them. Derived from the rows already
			// polled, never a second query — a chip that disagrees with the board it links
			// to is worse than no chip.
			pending_qr_count: this.active_orders.filter(
				(o) => (o.docstatus === 0 && o.order_source === "QR") || cint(o.pending_items) > 0
			).length,
			net,
			service,
			// Same rule the legacy renderer applies to the two buttons: something to
			// sell, a shift to sell it under, and a table if the order needs one.
			can_submit: Boolean(
				this.cart.length &&
					this.data &&
					this.data.active_shift &&
					!(this.order_type === "Dine-In" && !this.table)
			),
			net_chip: this.net_chip(),
		});
	}

	// ---------------------------------------------------------- live orders ---

	/** Refresh the strip of orders still in play.
	 *
	 * Failures are swallowed on purpose. This is ambient information beside the till,
	 * and a terminal that has lost the network is already showing that in the status
	 * chip — throwing a second error dialog over the cashier's cart would make an
	 * outage worse than it is, for a panel nobody is waiting on.
	 */
	async load_active_orders() {
		if (!this.outlet) return;
		try {
			const r = await frappe.call({
				method: "rms.api.pos.get_active_orders",
				args: { outlet: this.outlet },
				quiet: true,
			});
			this.active_orders = r.message || [];
			this.push_state();
		} catch (e) {
			// Leave the last known list on screen rather than blanking it: stale tickets
			// are more use than none, and they stop being stale on the next poll.
		}
	}

	start_order_poll() {
		this.stop_order_poll();
		// Slow on purpose. Orders age in minutes, so a faster poll would only add load
		// to a server that is also settling invoices during the same service.
		this.order_timer = setInterval(() => this.load_active_orders(), ORDER_POLL_MS);
	}

	stop_order_poll() {
		if (this.order_timer) clearInterval(this.order_timer);
		this.order_timer = null;
	}

	open_order(name) {
		frappe.set_route("Form", "RMS Order", name);
	}

	/** Hand the board the outlet the cashier is actually working, not whichever one
	 *  sorts first — they are asking about the service in front of them. */
	open_orders_board() {
		frappe.route_options = { outlet: this.outlet };
		frappe.set_route("rms-orders");
	}

	set_order_type(type) {
		this.order_type = type;
		if (type !== "Dine-In") this.table = null;
		this.render_all();
	}

	change_covers(delta) {
		this.guest_count = Math.max(1, (this.guest_count || 1) + delta);
	}

	/** Take one off the menu tile's stepper.
	 *
	 * An item can sit on several cart lines once modifiers are involved, and the tile
	 * shows the total across all of them. Decrementing the newest line is the one rule
	 * a cashier can predict: it undoes the last tap.
	 */
	decrement_item(item_code) {
		for (let i = this.cart.length - 1; i >= 0; i--) {
			if (this.cart[i].item_code === item_code) return this.change_qty(i, -1);
		}
	}

	render_all() {
		if (this.react) return this.push_state();
		this.render_order_types();
		this.render_table_slot();
		this.render_guest();
		this.render_groups();
		this.render_items();
		this.render_cart();
	}

	render_order_types() {
		if (this.react) return this.push_state();

		const types = ["Dine-In", "Takeaway", "Counter", "Delivery"];
		this.$types.html(
			types
				.map(
					(t) =>
						`<button class="btn btn-sm rms-order-type ${
							t === this.order_type ? "btn-primary" : "btn-default"
						}" data-type="${t}">${__(t)}</button>`
				)
				.join("")
		);
	}

	render_table_slot() {
		if (this.react) return this.push_state();

		if (this.order_type !== "Dine-In") {
			this.$table_slot.empty();
			return;
		}

		const label = this.table ? this.table_label(this.table) : __("Select Table");
		this.$table_slot.html(
			`<button class="btn btn-sm ${
				this.table ? "btn-success" : "btn-default"
			} rms-pick-table">${frappe.utils.escape_html(label)}</button>`
		);
	}

	table_label(name) {
		const t = (this.data.tables || []).find((x) => x.name === name);
		return t ? `${__("Table")} ${t.table_number}` : name;
	}

	render_groups() {
		if (this.react) return this.push_state();

		const groups = this.data.item_groups || [];
		const chip = (label, value, active) =>
			`<button class="btn btn-sm rms-group-chip ${
				active ? "btn-primary" : "btn-default"
			}" data-group="${frappe.utils.escape_html(value || "")}">${frappe.utils.escape_html(
				label
			)}</button>`;

		this.$groups.html(
			chip(__("All"), "", !this.active_group) +
				groups.map((g) => chip(g.name, g.name, this.active_group === g.name)).join("")
		);
	}

	render_items() {
		if (this.react) return this.push_state();

		const term = this.search_term;
		const items = (this.data.items || []).filter((i) => {
			if (this.active_group && i.item_group !== this.active_group) return false;
			if (!term) return true;
			return (
				(i.item_name || "").toLowerCase().includes(term) ||
				(i.item_code || "").toLowerCase().includes(term)
			);
		});

		if (!items.length) {
			this.$grid.html(`<div class="rms-empty">${__("No items match.")}</div>`);
			return;
		}

		this.$grid.html(
			items
				.map((i) => {
					const img = i.image
						? `<img src="${frappe.utils.escape_html(i.image)}" alt="">`
						: `<div class="rms-item-initial">${frappe.utils.escape_html(
								(i.item_name || i.item_code).slice(0, 2).toUpperCase()
						  )}</div>`;
					return `
						<div class="rms-item-card" data-item="${frappe.utils.escape_html(i.item_code)}">
							<div class="rms-item-thumb">${img}</div>
							<div class="rms-item-name">${frappe.utils.escape_html(i.item_name || i.item_code)}</div>
							<div class="rms-item-rate">${format_currency(i.rate)}</div>
						</div>`;
				})
				.join("")
		);
	}

	render_cart() {
		if (this.react) return this.push_state();

		if (!this.cart.length) {
			this.$lines.html(`<div class="rms-empty">${__("Cart is empty.")}</div>`);
		} else {
			this.$lines.html(
				this.cart
					.map((line, idx) => {
						const mods = (line.modifiers || [])
							.map(
								(m) =>
									`<div class="rms-line-mod">+ ${frappe.utils.escape_html(
										m.modifier_name || m.modifier_item
									)} (${format_currency(m.rate * m.qty)})</div>`
							)
							.join("");

						return `
							<div class="rms-cart-line" data-idx="${idx}">
								<div class="rms-line-main">
									<div class="rms-line-name">
										${frappe.utils.escape_html(line.item_name)}
										<span class="rms-line-course">${__(line.course)}</span>
									</div>
									<div class="rms-line-amount">${format_currency(this.line_total(line))}</div>
								</div>
								${mods}
								<div class="rms-line-controls">
									<button class="btn btn-xs btn-default rms-qty-down">−</button>
									<span class="rms-line-qty">${line.qty}</span>
									<button class="btn btn-xs btn-default rms-qty-up">+</button>
									<span class="rms-line-rate">@ ${format_currency(line.rate)}</span>
									<button class="btn btn-xs btn-danger rms-line-remove">×</button>
								</div>
							</div>`;
					})
					.join("")
			);
		}

		this.render_totals();
	}

	line_total(line) {
		const mods = (line.modifiers || []).reduce((s, m) => s + m.rate * m.qty, 0);
		return line.qty * line.rate + mods;
	}

	cart_total() {
		return this.cart.reduce((s, l) => s + this.line_total(l), 0);
	}

	render_totals() {
		if (this.react) return this.push_state();

		const net = this.cart_total();
		const outlet = (this.data && this.data.outlet) || {};
		const service = outlet.apply_service_charge
			? (net * (outlet.service_charge_percentage || 0)) / 100
			: 0;

		this.$totals.html(`
			<div class="rms-total-row"><span>${__("Net Total")}</span><b>${format_currency(net)}</b></div>
			${
				service
					? `<div class="rms-total-row"><span>${__(
							"Service Charge"
					  )}</span><b>${format_currency(service)}</b></div>`
					: ""
			}
			<div class="rms-total-row rms-grand"><span>${__("Total")}</span><b>${format_currency(
			net + service
		)}</b></div>
			<div class="rms-total-note">${__("Tax is applied on the invoice.")}</div>
		`);

		const ready = this.cart.length > 0 && this.data && this.data.active_shift;
		const needs_table = this.order_type === "Dine-In" && !this.table;

		this.page.main.find(".rms-send-kitchen").prop("disabled", !ready || needs_table);
		this.page.main.find(".rms-pay").prop("disabled", !ready || needs_table);
	}

	// ---------------------------------------------------------------- cart ---

	add_to_cart(item_code) {
		const item = (this.data.items || []).find((i) => i.item_code === item_code);
		if (!item) return;

		const existing = this.cart.find(
			(l) => l.item_code === item_code && !(l.modifiers || []).length
		);
		if (existing) {
			existing.qty += 1;
		} else {
			this.cart.push({
				item_code: item.item_code,
				item_name: item.item_name || item.item_code,
				qty: 1,
				rate: item.rate,
				course: "Main Course",
				modifiers: [],
			});
		}

		this.render_cart();
	}

	change_qty(idx, delta) {
		const line = this.cart[idx];
		if (!line) return;

		line.qty += delta;
		if (line.qty <= 0) this.cart.splice(idx, 1);
		this.render_cart();
	}

	remove_line(idx) {
		this.cart.splice(idx, 1);
		this.render_cart();
	}

	clear_cart() {
		if (!this.cart.length) return;
		// While extending a bill this only ever holds the round being added; the lines
		// already with the kitchen are not the cashier's to clear from here.
		const message = this.adding_to
			? __("Clear this round? The items already sent stay on the bill.")
			: __("Clear the whole order?");

		frappe.confirm(message, () => {
			this.cart = [];
			this.render_cart();
		});
	}

	open_line_dialog(idx) {
		const line = this.cart[idx];
		if (!line) return;

		const modifier_options = (this.data.items || []).map((i) => i.item_code);

		const d = new frappe.ui.Dialog({
			title: line.item_name,
			fields: [
				{
					fieldname: "course",
					label: __("Course"),
					fieldtype: "Select",
					options: ["Appetizer", "Main Course", "Dessert", "Beverage", "Held"].join(
						"\n"
					),
					default: line.course,
				},
				{
					fieldname: "special_instructions",
					label: __("Special Instructions"),
					fieldtype: "Small Text",
					default: line.special_instructions,
				},
				{ fieldtype: "Section Break", label: __("Modifiers") },
				{
					fieldname: "modifiers",
					fieldtype: "Table",
					cannot_add_rows: false,
					in_place_edit: true,
					data: (line.modifiers || []).map((m) => Object.assign({}, m)),
					get_data: () => (line.modifiers || []).map((m) => Object.assign({}, m)),
					fields: [
						{
							fieldname: "modifier_item",
							label: __("Item"),
							fieldtype: "Autocomplete",
							options: modifier_options,
							in_list_view: 1,
							columns: 5,
							reqd: 1,
						},
						{
							fieldname: "qty",
							label: __("Qty"),
							fieldtype: "Float",
							default: 1,
							in_list_view: 1,
							columns: 2,
						},
						{
							fieldname: "rate",
							label: __("Rate"),
							fieldtype: "Currency",
							in_list_view: 1,
							columns: 3,
						},
					],
				},
			],
			primary_action_label: __("Apply"),
			primary_action: (values) => {
				line.course = values.course;
				line.special_instructions = values.special_instructions;
				line.modifiers = (values.modifiers || [])
					.filter((m) => m.modifier_item)
					.map((m) => {
						const src = (this.data.items || []).find(
							(i) => i.item_code === m.modifier_item
						);
						return {
							modifier_item: m.modifier_item,
							modifier_name: src ? src.item_name : m.modifier_item,
							qty: m.qty || 1,
							rate: m.rate || (src ? src.rate : 0),
						};
					});

				d.hide();
				this.render_cart();
			},
		});
		d.show();
	}

	// --------------------------------------------------------------- table ---

	async open_table_picker() {
		const r = await frappe.call({
			method: "rms.api.table.get_floor_plan",
			args: { outlet: this.outlet },
			freeze: true,
		});

		const areas = r.message || [];
		const html = areas
			.map(
				(area) => `
				<div class="rms-picker-area">
					<div class="rms-picker-area-name">${frappe.utils.escape_html(area.area_name)}</div>
					<div class="rms-picker-tables">
						${area.tables
							.map(
								(t) => `
							<button class="rms-picker-table rms-status-${t.status.toLowerCase()}"
								data-table="${frappe.utils.escape_html(t.name)}"
								${t.status === "Occupied" || t.status === "Billed" ? "disabled" : ""}>
								<b>${frappe.utils.escape_html(t.table_number)}</b>
								<small>${__(t.status)}</small>
							</button>`
							)
							.join("")}
					</div>
				</div>`
			)
			.join("");

		// The head count rides along with the table rather than sitting on the order
		// panel: "table 6, party of four" is one decision, and `guest_count` has to
		// reach the order either way — average spend per head, heads per shift and
		// kitchen pacing are all built on it.
		//
		// Labelled "Guests", not the trade word "Covers". Everyone who has waited a
		// table knows what a cover is and nobody else does, and the DocType field has
		// said "Guest Count" all along.
		const covers_html = () => `
			<div class="rms-picker-covers">
				<span>${__("Guests")}</span>
				<div class="rms-cover-stepper">
					<button type="button" class="rms-cover-step" data-delta="-1">&minus;</button>
					<b class="rms-cover-count">${this.guest_count}</b>
					<button type="button" class="rms-cover-step" data-delta="1">+</button>
				</div>
			</div>`;

		const d = new frappe.ui.Dialog({
			title: __("Select Table"),
			size: "large",
			fields: [
				{ fieldtype: "HTML", fieldname: "covers", options: covers_html() },
				{ fieldtype: "HTML", options: `<div class="rms-table-picker">${html}</div>` },
			],
		});

		d.$wrapper.on("click", ".rms-cover-step", (e) => {
			this.change_covers(cint($(e.currentTarget).data("delta")));
			d.$wrapper.find(".rms-cover-count").text(this.guest_count);
		});

		d.$wrapper.on("click", ".rms-picker-table", (e) => {
			this.table = $(e.currentTarget).data("table");
			d.hide();
			this.render_table_slot();
			this.render_totals();
		});

		d.show();
	}

	// ------------------------------------------------------------ checkout ---

	build_payload() {
		return {
			outlet: this.outlet,
			order_type: this.order_type,
			table: this.table,
			// Covers only mean anything for a seated order; sending 2 for a takeaway would
			// inflate every cover-based figure in reporting.
			guest_count: this.order_type === "Dine-In" ? this.guest_count : null,
			customer: this.customer || null,
			shift_session: this.data.active_shift ? this.data.active_shift.name : null,
			idempotency_key: this.idempotency_key || frappe.utils.get_random(24),
			items: this.cart.map((l) => ({
				item_code: l.item_code,
				qty: l.qty,
				rate: l.rate,
				course: l.course,
				special_instructions: l.special_instructions,
				modifiers: (l.modifiers || []).map((m) => ({
					modifier_item: m.modifier_item,
					qty: m.qty,
					rate: m.rate,
				})),
			})),
		};
	}

	async send_to_kitchen() {
		// Extending an open bill is a different call: the order exists, so this appends to
		// it and fires only the new lines rather than creating a second order for the table.
		if (this.adding_to) return this.send_round_to_kitchen();

		// Keep one key for the lifetime of this cart so a retry cannot double-post.
		this.idempotency_key = this.idempotency_key || frappe.utils.get_random(24);

		const r = await frappe.call({
			method: "rms.api.pos.submit_pos_order",
			args: { order_payload: JSON.stringify(this.build_payload()) },
			freeze: true,
			freeze_message: __("Sending to kitchen…"),
		});

		frappe.show_alert({
			message: __("Order {0} fired", [r.message.order_id]),
			indicator: "green",
		});

		this.reset_after_order();
	}

	/** Take the guest's money.
	 *
	 * Two callers, one dialog. Called with nothing it settles the cart on screen — the order
	 * is created and settled in the same gesture, and a connectivity failure hands the sale
	 * to the offline outbox. Called with a bill from `get_order_for_payment` it settles an
	 * order that already exists, which is the dine-in case (the food was fired long before
	 * anyone asked for the bill) and every split share.
	 */
	async open_payment_dialog(bill = null) {
		// Paying while extending a bill: post the round first, then settle the whole thing.
		// Doing it the other way round would invoice the order and then be unable to add to
		// it, because `add_order_items` refuses an order that already has an invoice.
		if (!bill && this.adding_to) {
			const added = this.cart.length
				? await this.commit_round()
				: { order_id: this.adding_to.name };
			if (!added) return;

			const refreshed = await this.fetch_bill(added.order_id);
			if (!refreshed) return;

			// Leave add mode before the dialog opens: the bill is about to be settled, and
			// `add_order_items` refuses an invoiced order, so staying in it offers a button
			// that can only fail.
			this.cancel_add_to_order();
			return this.open_payment_dialog(refreshed);
		}

		const all_modes = this.data.modes_of_payment || [];
		if (!all_modes.length) {
			frappe.msgprint({
				title: __("No Usable Tender"),
				indicator: "red",
				message: __(
					"No Mode of Payment has an account set for {0}. Configure one before taking payment.",
					[this.data.outlet.company]
				),
			});
			return;
		}

		const modes = all_modes.map((m) => m.name);
		// Pre-fill Cash rather than whatever sorts first: a cashier tendering the whole
		// bill to an unintended mode is a real mistake, not a theoretical one. Match the
		// name before the type — ERPNext's `type` is an accounting classification, and a
		// wallet like bKash is a "Cash" mode that sorts ahead of the real one.
		const default_mode = (
			all_modes.find((m) => m.name === "Cash") ||
			all_modes.find((m) => m.type === "Cash") ||
			all_modes[0]
		).name;

		const total = this.cart_total();
		const outlet = this.data.outlet || {};
		const service = outlet.apply_service_charge
			? (total * (outlet.service_charge_percentage || 0)) / 100
			: 0;
		// An existing bill has already been through the server's arithmetic, tax included.
		// The cart has not, which is why only that path carries the "excl. tax" caption.
		const payable = bill ? flt(bill.total_payable) : total + service;
		const customer = bill ? bill.customer : this.customer;

		// Points are capped against this bill, so ask with the amount in hand.
		const balance = customer ? await this.fetch_loyalty(customer, payable) : null;
		const has_points = Boolean(
			balance && balance.enrolled && balance.max_redeemable_points > 0
		);

		const fields = [
			{
				fieldtype: "HTML",
				fieldname: "payable_html",
				options: `<div class="rms-pay-total">${__("Payable")}: <b>${format_currency(
					payable
				)}</b> <small>${
					bill ? __("bill {0}", [bill.name]) : __("excl. tax, applied on the invoice")
				}</small></div>`,
			},
			// How the guest is paying, asked here rather than on the order panel: it is
			// part of taking the money, and the panel made the cashier choose twice.
			{
				fieldtype: "HTML",
				fieldname: "tender_html",
				options: this.tender_tiles_html(modes),
			},
		];

		if (has_points) {
			fields.push({
				fieldname: "redeem_points",
				label: __("Redeem Points"),
				fieldtype: "Int",
				default: 0,
				description: __("{0} available, up to {1} on this bill (1 pt = {2})", [
					balance.loyalty_points,
					balance.max_redeemable_points,
					format_currency(balance.conversion_factor),
				]),
			});
		}

		modes.forEach((mode) => {
			fields.push({
				fieldname: `pay_${frappe.scrub(mode)}`,
				label: mode,
				fieldtype: "Currency",
				default: mode === default_mode ? payable : 0,
			});
		});

		// A cashier on a touch terminal was typing amounts with the on-screen keyboard,
		// every sale. The keypad and quick-tender buttons below are the single biggest
		// speed win on this screen; `change_html` exists because handing back cash from
		// a number you worked out in your head is how tills come up short.
		fields.push(
			{ fieldtype: "HTML", fieldname: "keypad", options: this.keypad_html(payable) },
			{ fieldtype: "HTML", fieldname: "change_html" }
		);

		const d = new frappe.ui.Dialog({
			title: bill ? __("Payment — Bill {0}", [bill.name]) : __("Payment"),
			fields,
			primary_action_label: __("Take Payment"),
			primary_action: async (values) => {
				const redeem = has_points ? cint(values.redeem_points) : 0;
				const payments = modes
					.map((mode) => ({
						mode_of_payment: mode,
						amount: values[`pay_${frappe.scrub(mode)}`] || 0,
					}))
					.filter((p) => p.amount > 0);

				// Points can cover the bill outright, and then there is no tender at all.
				if (!payments.length && !redeem) {
					frappe.msgprint(__("Enter at least one payment amount."));
					return;
				}

				if (bill) {
					d.hide();
					await this.settle_existing_bill(bill, payments, redeem);
					return;
				}

				d.hide();
				this.idempotency_key = this.idempotency_key || frappe.utils.get_random(24);

				const payload = this.build_payload();

				let submitted, settled;
				try {
					submitted = await frappe.call({
						method: "rms.api.pos.submit_pos_order",
						args: { order_payload: JSON.stringify(payload) },
						freeze: true,
						freeze_message: __("Creating order…"),
					});

					settled = await frappe.call({
						method: "rms.api.pos.settle_order",
						args: this.settle_args(submitted.message.order_id, payments, redeem),
						freeze: true,
						freeze_message: __("Taking payment…"),
					});
				} catch (err) {
					if (!this.is_offline_error(err)) throw err;

					// The guest has paid and is leaving; the sale must not evaporate because
					// the network did. Hold it on the terminal and replay when the link is back.
					// The tender rides along so the replay posts a *paid* order — submit_pos_order
					// settles inline when the payload carries payments, which is why the online
					// path above deliberately does not send them.
					// Snapshot before `reset_after_order` clears the cart — the receipt cannot
					// be rebuilt from the payload alone, which carries item codes and no names.
					const receipt = this.receipt_snapshot({ payments, redeem, payable });

					this.enqueue(
						{ ...payload, payments, ...(redeem ? { redeem_points: redeem } : {}) },
						{ total: payable, redeem, receipt }
					);

					// The guest has paid and is leaving, so paper comes before the dialog.
					const queued = this.outbox();
					this.print_provisional_receipt(queued[queued.length - 1]);

					frappe.msgprint({
						title: __("Saved Offline"),
						indicator: "orange",
						// One unsplit literal on purpose: Frappe's translation extractor reads the
						// argument to __() literally, so a concatenation reaches translators as
						// three fragments they cannot reorder — and in most languages the clause
						// order differs from English.
						message: __(
							"No connection, so this order is held on this terminal and will post automatically when the network returns. A <b>provisional</b> receipt has been sent to the printer; it carries no invoice number, and the full invoice is issued when the order syncs."
						),
						primary_action: {
							label: __("Print Again"),
							action: () =>
								this.print_provisional_receipt(queued[queued.length - 1]),
						},
					});
					this.reset_after_order();
					return;
				}

				const order_id = submitted.message.order_id;
				frappe.msgprint({
					title: __("Paid"),
					indicator: "green",
					message: __("Invoice {0} created. Change: {1}", [
						settled.message.invoice_id,
						format_currency(settled.message.change_amount),
					]),
					primary_action: {
						label: __("Print Receipt"),
						action: () => this.print_receipt(order_id),
					},
				});

				this.reset_after_order();
			},
		});

		if (has_points) {
			// Keep the tender line honest as points are typed: a cashier must never be
			// left to subtract the redemption in their head and collect the wrong cash.
			d.fields_dict.redeem_points.df.onchange = () => {
				const cash_field =
					(d.rms_active_field && d.rms_active_field()) ||
					`pay_${frappe.scrub(default_mode)}`;
				const wanted = Math.max(
					0,
					Math.min(cint(d.get_value("redeem_points")), balance.max_redeemable_points)
				);
				if (wanted !== cint(d.get_value("redeem_points")))
					d.set_value("redeem_points", wanted);

				const discount = wanted * balance.conversion_factor;
				const due = Math.max(0, payable - discount);
				// Refresh the change line only once the tender has actually landed —
				// set_value is async, and reading it early reports the old amount.
				Promise.resolve(d.set_value(cash_field, due)).then(
					() => d.rms_refresh_change && d.rms_refresh_change()
				);
				d.fields_dict.payable_html.$wrapper.html(
					`<div class="rms-pay-total">${__("Payable")}: <b>${format_currency(due)}</b>
					${
						discount
							? `<small>${__("after {0} in points", [
									format_currency(discount),
							  ])}</small>`
							: `<small>${__("excl. tax, applied on the invoice")}</small>`
					}</div>`
				);
			};
		}

		this.wire_keypad(d, modes, default_mode, payable, balance);
		d.show();
	}

	/** Arguments for `settle_order`, omitting the redemption when there is none.
	 *
	 * Not `redeem_points: redeem || null`, which is what this used to be. `frappe.call`
	 * passes a JS `null` straight into the form body, where it is serialised as an empty
	 * string — and `settle_order` annotates the parameter `int | None`, so Frappe's pydantic
	 * argument coercion rejects `''` with a 417 before the method is ever entered. Every
	 * sale that redeemed no points failed that way, which is most of them; the browser suite
	 * missed it because its one settlement always redeems 50.
	 *
	 * An absent key gets the Python default instead, which is what was meant all along.
	 */
	settle_args(order, payments, redeem) {
		const args = { order, payments: JSON.stringify(payments) };
		if (redeem) args.redeem_points = cint(redeem);
		return args;
	}

	/* -------------------------------------------------- existing bills -- */

	/** Act on a bill handed over by another page.
	 *
	 * Read once and cleared, because `frappe.route_options` survives until something takes
	 * it — leaving it set would reopen the same bill every time the cashier came back to
	 * the till. Called from `on_page_show`, so it works both on first load and on a return
	 * to a page Desk had cached.
	 */
	consume_route_options() {
		const options = frappe.route_options || {};
		const pay = options.settle_order;
		const split = options.split_order;
		const add = options.add_to_order;
		if (!pay && !split && !add) return;

		frappe.route_options = {};

		// `select_outlet` is what loads the tender list the pay dialog needs; on first load
		// it is still in flight, so wait for the data rather than opening onto an empty one.
		this.when_ready(() => {
			if (pay) return this.open_bill(pay);
			if (split) return this.open_split_dialog(split);
			return this.start_add_to_order(add);
		});
	}

	when_ready(fn) {
		if (this.data) return fn();
		setTimeout(() => this.when_ready(fn), 150);
	}

	/** Fetch a submitted order and open the pay dialog on it. */
	async open_bill(order) {
		const bill = await this.fetch_bill(order);
		if (bill) this.open_payment_dialog(bill);
	}

	async fetch_bill(order) {
		try {
			const r = await frappe.call({
				method: "rms.api.pos.get_order_for_payment",
				args: { order },
				freeze: true,
				freeze_message: __("Opening bill…"),
			});
			return r.message;
		} catch (e) {
			return null;
		}
	}

	/** Settle an order that already exists on the server.
	 *
	 * Deliberately without the offline outbox that the cart path has. The outbox replays
	 * whole orders through `sync_offline_orders`, and this order has already been posted —
	 * queueing it would create a second one. A bill that cannot be paid because the link is
	 * down simply stays open, which is the truthful outcome: the food is already sold and
	 * the table is still occupied either way.
	 */
	async settle_existing_bill(bill, payments, redeem) {
		let settled;
		try {
			settled = await frappe.call({
				method: "rms.api.pos.settle_order",
				args: this.settle_args(bill.name, payments, redeem),
				freeze: true,
				freeze_message: __("Taking payment…"),
			});
		} catch (err) {
			if (!this.is_offline_error(err)) throw err;

			frappe.msgprint({
				title: __("No Connection"),
				indicator: "red",
				message: __(
					"This bill could not be paid because the terminal is offline. Nothing has been charged and the bill is still open — try again when the network returns."
				),
			});
			return;
		}

		frappe.msgprint({
			title: __("Paid"),
			indicator: "green",
			message: __("Invoice {0} created. Change: {1}", [
				settled.message.invoice_id,
				format_currency(settled.message.change_amount),
			]),
			primary_action: {
				label: __("Print Receipt"),
				action: () => this.print_receipt(bill.name),
			},
		});

		// Tables may have been freed by that payment; the cart on screen is untouched.
		this.select_outlet(this.outlet);
	}

	/* ------------------------------------------------------ add a round -- */

	/** Point the till at an order that is already open, so the next items join it.
	 *
	 * A mode on the cart rather than a dialog: choosing what to add needs the menu grid, the
	 * search, the group chips and the modifier dialog — which is this screen. So the cart
	 * becomes the new round, and the lines already sent sit above it, read-only.
	 */
	async start_add_to_order(order) {
		const bill = await this.fetch_bill(order);
		if (!bill) return;

		if (bill.sales_invoice) {
			frappe.msgprint({
				title: __("Already Paid"),
				indicator: "orange",
				message: __("Bill {0} is settled. Start a new order instead.", [bill.name]),
			});
			return;
		}

		if (this.cart.length) {
			// Whatever is on screen belongs to a different, unsent order. Silently folding it
			// into someone else's bill is the one mistake this mode could make that money
			// cannot be got back from.
			const proceed = await new Promise((resolve) =>
				frappe.confirm(
					__("The current cart has not been sent. Discard it and add to bill {0}?", [
						bill.name,
					]),
					() => resolve(true),
					() => resolve(false)
				)
			);
			if (!proceed) return;
		}

		this.adding_to = bill;
		this.cart = [];
		// The order owns these now; the cashier is extending a bill, not composing one.
		this.order_type = bill.order_type;
		this.table = bill.dining_table;
		this.customer = bill.customer;
		this.loyalty = null;
		this.idempotency_key = null;

		this.render_all();
		frappe.show_alert({
			message: __("Adding to bill {0}", [bill.name]),
			indicator: "blue",
		});
	}

	cancel_add_to_order() {
		this.adding_to = null;
		this.cart = [];
		this.table = null;
		this.customer = null;
		this.loyalty = null;
		this.render_all();
	}

	/** Lines already with the kitchen, for the read-only block above the new round. */
	sent_lines() {
		if (!this.adding_to) return [];
		return (this.adding_to.items || []).filter((row) => !row.is_voided && !row.split_to_order);
	}

	sent_total() {
		return this.sent_lines().reduce((sum, row) => sum + flt(row.net_amount), 0);
	}

	/** Post the new round onto the open bill and fire only those lines.
	 *
	 * No offline outbox, for the reason `settle_existing_bill` has none: the outbox replays
	 * whole orders through `sync_offline_orders`, and this order already exists on the
	 * server, so queueing it would post a second one.
	 */
	async commit_round() {
		if (!this.adding_to || !this.cart.length) return null;

		this.round_key = this.round_key || frappe.utils.get_random(24);

		try {
			const r = await frappe.call({
				method: "rms.api.pos.add_order_items",
				args: {
					order: this.adding_to.name,
					items: JSON.stringify(this.build_payload().items),
					idempotency_key: this.round_key,
				},
				freeze: true,
				freeze_message: __("Sending to kitchen…"),
			});

			this.round_key = null;
			this.cart = [];
			return r.message;
		} catch (err) {
			if (!this.is_offline_error(err)) throw err;

			frappe.msgprint({
				title: __("No Connection"),
				indicator: "red",
				message: __(
					"This round was not sent, because the terminal is offline and the bill it belongs to lives on the server. Nothing has been added — try again when the network returns."
				),
			});
			return null;
		}
	}

	async send_round_to_kitchen() {
		const result = await this.commit_round();
		if (!result) return;

		// Stay on the bill: a table that orders a second round often orders a third.
		this.adding_to = await this.fetch_bill(result.order_id);
		this.render_all();

		frappe.show_alert({
			message: __("Round sent. Bill {0} is now {1}", [
				result.order_id,
				format_currency(result.total_payable),
			]),
			indicator: "green",
		});
	}

	/* --------------------------------------------------------- bill split -- */

	/** Move part of a bill onto a second one that pays separately (FR-03-003).
	 *
	 * This is Odoo's split screen: pick lines and quantities, and what you pick becomes its
	 * own order. Nothing here part-pays anything — the share that walks to the till gets a
	 * bill of its own, and the table keeps the remainder.
	 */
	async open_split_dialog(order) {
		const bill = await this.fetch_bill(order);
		if (!bill) return;

		const lines = (bill.items || []).filter((row) => !row.is_voided && !row.split_to_order);
		if (!lines.length) {
			frappe.msgprint(__("Nothing left on this bill to move."));
			return;
		}

		//: How many units of each line move to the new bill, keyed by item row name.
		const moving = {};
		const seats = [...new Set(lines.map((l) => l.seat_number).filter(Boolean))].sort(
			(a, b) => a - b
		);

		const d = new frappe.ui.Dialog({
			title: __("Split Bill {0}", [bill.name]),
			size: "large",
			fields: [
				{ fieldtype: "HTML", fieldname: "seats" },
				{ fieldtype: "HTML", fieldname: "lines" },
				{ fieldtype: "HTML", fieldname: "totals" },
			],
			primary_action_label: __("Split"),
			primary_action: () => this.confirm_split(d, bill, moving),
		});

		const line_total = (row, qty) => (flt(row.net_amount) / flt(row.qty)) * qty;

		const render = () => {
			const moved = lines.reduce(
				(sum, row) => sum + line_total(row, moving[row.name] || 0),
				0
			);
			const stays = lines.reduce(
				(sum, row) => sum + line_total(row, flt(row.qty) - (moving[row.name] || 0)),
				0
			);

			d.fields_dict.lines.$wrapper.html(
				`<div class="rms-split-lines">${lines
					.map((row) => {
						const taken = moving[row.name] || 0;
						return `<div class="rms-split-line ${
							taken ? "is-moving" : ""
						}" data-row="${row.name}">
							<div class="rms-split-name">
								${frappe.utils.escape_html(row.item_name || row.item_code)}
								${
									row.seat_number
										? `<span class="rms-split-seat">${__("Seat {0}", [
												row.seat_number,
										  ])}</span>`
										: ""
								}
							</div>
							<div class="rms-split-qty">
								<button type="button" class="btn btn-xs rms-split-less" data-row="${row.name}">&minus;</button>
								<span class="rms-split-count">${taken}<small> / ${flt(row.qty)}</small></span>
								<button type="button" class="btn btn-xs rms-split-more" data-row="${row.name}">+</button>
							</div>
							<div class="rms-split-amount">${format_currency(line_total(row, taken))}</div>
						</div>`;
					})
					.join("")}</div>`
			);

			d.fields_dict.totals.$wrapper.html(
				`<div class="rms-split-totals">
					<div><span>${__("This share")}</span><b>${format_currency(moved)}</b></div>
					<div><span>${__("Remains on the bill")}</span><b>${format_currency(stays)}</b></div>
				</div>`
			);

			d.get_primary_btn().prop("disabled", moved <= 0);
		};

		if (seats.length) {
			d.fields_dict.seats.$wrapper.html(
				`<div class="rms-split-seats">
					<span class="rms-split-seats-label">${__("Whole seat")}</span>
					${seats
						.map(
							(s) =>
								`<button type="button" class="btn btn-xs btn-default rms-split-seat-pick" data-seat="${s}">${__(
									"Seat {0}",
									[s]
								)}</button>`
						)
						.join("")}
					<button type="button" class="btn btn-xs btn-default rms-split-clear">${__("Clear")}</button>
				</div>`
			);
		}

		// A seat is only a preset over the same line selection — FR-03-003 asks for seat
		// assignment, and `seat_number` is already on every row, so it costs one filter.
		d.$wrapper.on("click", ".rms-split-seat-pick", (e) => {
			const seat = cint($(e.currentTarget).data("seat"));
			lines.forEach((row) => {
				if (row.seat_number === seat) moving[row.name] = flt(row.qty);
			});
			render();
		});

		d.$wrapper.on("click", ".rms-split-clear", () => {
			Object.keys(moving).forEach((key) => delete moving[key]);
			render();
		});

		d.$wrapper.on("click", ".rms-split-more", (e) => {
			const name = String($(e.currentTarget).data("row"));
			const row = lines.find((l) => l.name === name);
			moving[name] = Math.min(flt(row.qty), (moving[name] || 0) + 1);
			render();
		});

		d.$wrapper.on("click", ".rms-split-less", (e) => {
			const name = String($(e.currentTarget).data("row"));
			moving[name] = Math.max(0, (moving[name] || 0) - 1);
			render();
		});

		d.$wrapper.addClass("rms-split-dialog");
		render();
		d.show();
	}

	async confirm_split(d, bill, moving) {
		const lines = Object.entries(moving)
			.filter(([, qty]) => qty > 0)
			.map(([item_row, qty]) => ({ item_row, qty }));

		if (!lines.length) return;

		d.hide();

		let result;
		try {
			result = await frappe.call({
				method: "rms.api.pos.split_order",
				args: {
					order: bill.name,
					lines: JSON.stringify(lines),
					// One key per dialog, so a double-tapped Split cannot bill the table twice.
					idempotency_key: frappe.utils.get_random(24),
				},
				freeze: true,
				freeze_message: __("Splitting…"),
			});
		} catch (err) {
			if (!this.is_offline_error(err)) throw err;

			frappe.msgprint({
				title: __("No Connection"),
				indicator: "red",
				message: __(
					"The bill was not split. Nothing has changed — try again when the network returns."
				),
			});
			return;
		}

		const split = result.message;
		frappe.msgprint({
			title: __("Bill Split"),
			indicator: "green",
			message: __("New bill {0} for {1}. {2} remains on bill {3}.", [
				split.order_id,
				format_currency(split.child_payable),
				format_currency(split.parent_payable),
				split.parent_order,
			]),
			primary_action: {
				label: __("Pay This Share Now"),
				action: () => {
					frappe.hide_msgprint();
					this.open_bill(split.order_id);
				},
			},
		});

		this.select_outlet(this.outlet);
	}

	/** Denominations a cashier is actually handed, derived from the bill.
	 *
	 * Hardcoding notes would be wrong in a multi-currency app, so round the bill up to
	 * the next sensible step instead: a ₹550 bill offers 600 / 1000, a ₹40 one offers
	 * 50 / 100. "Exact" covers the card and no-change cases.
	 */
	quick_tenders(payable) {
		const steps = [10, 50, 100, 500, 1000, 5000];
		const out = [];
		for (const step of steps) {
			const up = Math.ceil(payable / step) * step;
			if (up > payable && !out.includes(up)) out.push(up);
			if (out.length === 3) break;
		}
		return out;
	}

	/** Tender tiles, built from what the outlet can actually settle.
	 *
	 * Never a hardcoded Cash/Card/Scan row, however well that reads in a mockup: a Mode
	 * of Payment with no account for the company makes ERPNext reject the invoice at
	 * submit, so offering one here would produce a failed sale *after* the guest has
	 * handed money over. The list arrives from the server already filtered.
	 *
	 * The tiles pick which tender the keypad types into; the amount fields below stay,
	 * because a split payment is two amounts and no single tile can express one.
	 */
	tender_tiles_html(modes) {
		const tiles = modes
			.map(
				(m) =>
					`<button type="button" class="rms-tender" data-mode="${frappe.utils.escape_html(
						m
					)}">${frappe.utils.escape_html(m)}</button>`
			)
			.join("");

		return `<div class="rms-tender-row">
			<div class="rms-tender-label">${__("Payment Method")}</div>
			<div class="rms-tender-tiles">${tiles}</div>
		</div>`;
	}

	keypad_html(payable) {
		const keys = ["7", "8", "9", "4", "5", "6", "1", "2", "3", "0", "00", "."];
		const pad = keys
			.map((k) => `<button type="button" class="rms-key" data-key="${k}">${k}</button>`)
			.join("");
		const quick = this.quick_tenders(payable)
			.map(
				(v) =>
					`<button type="button" class="rms-quick" data-amount="${v}">${format_currency(
						v
					)}</button>`
			)
			.join("");

		return `<div class="rms-keypad">
			<div class="rms-keypad-grid">
				${pad}
				<button type="button" class="rms-key rms-key-wide" data-key="back">&#9003;</button>
				<button type="button" class="rms-key rms-key-clear" data-key="clear">C</button>
			</div>
			<div class="rms-quick-col">
				<button type="button" class="rms-quick rms-quick-exact" data-amount="exact">${__("Exact")}</button>
				${quick}
			</div>
		</div>`;
	}

	/** Drive the tender fields from the keypad.
	 *
	 * The keypad edits whichever tender was last focused, defaulting to cash, so a split
	 * payment is "tap Card, type, tap Cash, type" rather than a mode switch.
	 */
	wire_keypad(d, modes, default_mode, payable, balance) {
		const field_of = (mode) => `pay_${frappe.scrub(mode)}`;
		let active = field_of(default_mode);
		let buffer = "";
		//: Has the cashier entered an amount, or is the dialog still showing the whole
		//: bill against the default tender? Until they have, picking a tender *moves*
		//: the bill; afterwards it splits what is left. Without the distinction, tapping
		//: Card on a fresh dialog fills Card with zero — the guess against Cash already
		//: covers the total — and the sale settles to the mode nobody chose.
		let touched = false;

		const mark_active = () => {
			modes.forEach((m) => {
				const f = d.fields_dict[field_of(m)];
				if (f) f.$wrapper.toggleClass("rms-tender-active", field_of(m) === active);
			});
			d.$wrapper
				.find(".rms-tender")
				.each((_i, el) =>
					$(el).toggleClass("is-active", field_of(String($(el).data("mode"))) === active)
				);
		};

		const due_now = () => {
			const redeemed = balance
				? cint(d.get_value("redeem_points")) * balance.conversion_factor
				: 0;
			return Math.max(0, payable - redeemed);
		};

		const refresh_change = () => {
			const tendered = modes.reduce((sum, m) => sum + flt(d.get_value(field_of(m))), 0);
			const change = tendered - due_now();
			const wrapper = d.fields_dict.change_html && d.fields_dict.change_html.$wrapper;
			if (!wrapper) return;
			// Only ever show change owed, never a negative. A shortfall is not "negative
			// change", it is an unfinished payment, and the server rejects it anyway.
			wrapper.html(
				`<div class="rms-change-row ${change > 0 ? "rms-change-due" : ""}">
					<span>${__("Change Due")}</span><b>${format_currency(Math.max(0, change))}</b>
				</div>`
			);
		};

		// `set_value` resolves asynchronously, so reading the field straight after it
		// returns the *previous* tender. That showed ৳50 change on a ৳500 note against a
		// ৳500 bill — a cashier following the screen hands back money that is not owed.
		const set_and_refresh = (field, value) =>
			Promise.resolve(d.set_value(field, value)).then(refresh_change);

		modes.forEach((m) => {
			const f = d.fields_dict[field_of(m)];
			if (!f) return;
			f.$input.on("focus", () => {
				active = field_of(m);
				buffer = "";
				mark_active();
			});
			// Typing on a physical keyboard must keep the change line honest too.
			f.$input.on("input", () => {
				touched = true;
				refresh_change();
			});
		});

		// Tapping a tender aims the keypad at it. On an untouched dialog it *moves* the
		// bill there, clearing the prefilled default; once amounts have been entered it
		// fills only what is still owed, so the second mode of a split does not
		// re-collect what the first already covered.
		d.$wrapper.on("click", ".rms-tender", (e) => {
			const mode = String($(e.currentTarget).data("mode"));
			if (!modes.includes(mode)) return;

			active = field_of(mode);
			buffer = "";
			mark_active();

			if (!touched) {
				const others = modes
					.map(field_of)
					.filter((f) => f !== active)
					.map((f) => set_and_refresh(f, 0));
				Promise.all(others).then(() => set_and_refresh(active, due_now()));
				return;
			}

			const tendered = modes.reduce(
				(sum, m) => (field_of(m) === active ? sum : sum + flt(d.get_value(field_of(m)))),
				0
			);
			set_and_refresh(active, Math.max(0, due_now() - tendered));
		});

		d.$wrapper.on("click", ".rms-key", (e) => {
			const key = $(e.currentTarget).data("key");
			if (key === "clear") buffer = "";
			else if (key === "back") buffer = buffer.slice(0, -1);
			else if (key === "." && buffer.includes(".")) return;
			else buffer += String(key);

			touched = true;
			set_and_refresh(active, flt(buffer) || 0);
		});

		d.$wrapper.on("click", ".rms-quick", (e) => {
			const raw = $(e.currentTarget).data("amount");
			const amount = raw === "exact" ? due_now() : flt(raw);
			buffer = String(amount);
			touched = true;
			set_and_refresh(active, amount);
		});

		// Scope the dialog restyle to this dialog rather than all Frappe dialogs — the
		// oversized primary button is right for "take the guest's money" and wrong for
		// every ordinary confirm in the desk.
		d.$wrapper.addClass("rms-pay-dialog");

		d.rms_refresh_change = refresh_change;
		// The points handler has to write the reduced amount into whichever tender is
		// selected, not the one that happened to be the default.
		d.rms_active_field = () => active;
		mark_active();
		refresh_change();
	}

	/** Print on the outlet's thermal printer if it has one, else the browser dialog.
	 *
	 * The server decides which: an outlet with no `RMS Printer` is a supported setup, and
	 * a printer that is switched off must still leave the cashier a way to hand over paper.
	 */
	async print_receipt(order) {
		let result = null;
		try {
			const r = await frappe.call({
				method: "rms.api.printing.print_receipt",
				args: { order },
			});
			result = r.message;
		} catch (e) {
			// Fall through to the browser dialog below.
		}

		if (result && result.printed) return;

		if (result && result.error) {
			frappe.show_alert({
				message: __("Thermal printer unreachable — opening the print dialog instead."),
				indicator: "orange",
			});
		}

		this.print_receipt_in_browser(order);
	}

	/* ------------------------------------------------ provisional receipt -- */

	/** Everything the offline receipt needs, captured while the cart still exists.
	 *
	 * Deliberately stored beside the payload rather than inside it. The payload is the
	 * published `submit_pos_order` contract and the server ignores what it does not know,
	 * so smuggling display fields through it would be invisible until someone tightened
	 * validation. This snapshot is presentation only: names, not codes, because the queued
	 * entry has to render a readable receipt hours later, possibly after a reload, with no
	 * menu in memory and no server to ask.
	 */
	receipt_snapshot({ payments, redeem, payable }) {
		const outlet = (this.data && this.data.outlet) || {};
		const net = this.cart_total();
		const service = outlet.apply_service_charge
			? (net * (outlet.service_charge_percentage || 0)) / 100
			: 0;
		const tendered = (payments || []).reduce((s, p) => s + p.amount, 0);

		return {
			outlet_name: outlet.outlet_name || this.outlet,
			company: outlet.company || "",
			order_type: this.order_type,
			table: this.table_number() || null,
			guest_count: this.order_type === "Dine-In" ? this.guest_count : null,
			server: frappe.session.user_fullname || frappe.session.user,
			printed_at: frappe.datetime.now_datetime(),
			lines: this.cart.map((l) => ({
				item_name: l.item_name || l.item_code,
				qty: l.qty,
				rate: l.rate,
				amount: this.line_total(l),
				modifiers: (l.modifiers || []).map((m) => ({
					name: m.modifier_name || m.modifier_item,
					qty: m.qty,
					rate: m.rate,
				})),
				special_instructions: l.special_instructions || null,
			})),
			net_total: net,
			service_charge: service,
			loyalty_amount: redeem || 0,
			grand_total: payable,
			payments: (payments || []).map((p) => ({ ...p })),
			change: Math.max(0, tendered - payable),
		};
	}

	table_number() {
		if (!this.table) return null;
		const row = (this.data.tables || []).find((t) => t.name === this.table);
		return row ? row.table_number : this.table;
	}

	/** An 80mm receipt built entirely in the browser, for a sale taken while offline.
	 *
	 * The server is by definition unreachable here, so neither of the normal paths can
	 * run: `rms.api.printing.print_receipt` is a server call, and the browser fallback
	 * opens `/printview`, which is also a server URL. Both fail with the network down, and
	 * the guest is standing there having already paid.
	 *
	 * This is rendered HTML rather than raw ESC/POS. A browser cannot open a TCP socket to
	 * a printer on port 9100, so bytes assembled client-side would have nowhere to go;
	 * `window.print()` reaching whatever the terminal has configured is the only route to
	 * paper that exists offline. Same 80mm geometry as `RMS Thermal Receipt` so it lands
	 * on the same stationery.
	 *
	 * It says PROVISIONAL as loudly as the layout allows, and carries no invoice number,
	 * because it is not a fiscal document — that only exists once the order replays. The
	 * idempotency key is printed so a disputed slip can be matched to the real invoice.
	 */
	provisional_receipt_html(entry) {
		const r = (entry && entry.receipt) || {};
		const esc = (v) => frappe.utils.escape_html(String(v == null ? "" : v));
		const money = (v) => format_currency(v || 0);
		const row = (label, value, cls) =>
			`<tr class="${cls || ""}"><td>${label}</td><td class="rms-r">${value}</td></tr>`;

		const lines = (r.lines || [])
			.map((l) => {
				const mods = (l.modifiers || [])
					.map(
						(m) =>
							`<tr><td class="rms-mod">+ ${esc(m.name)}</td>` +
							`<td class="rms-r rms-mod">${money(m.rate * m.qty)}</td></tr>`
					)
					.join("");
				const note = l.special_instructions
					? `<tr><td colspan="2" class="rms-mod">* ${esc(
							l.special_instructions
					  )}</td></tr>`
					: "";
				return (
					`<tr><td>${esc(l.item_name)}</td><td class="rms-r">${money(
						l.amount
					)}</td></tr>` +
					`<tr><td colspan="2" class="rms-sub">${l.qty} &times; ${money(
						l.rate
					)}</td></tr>` +
					mods +
					note
				);
			})
			.join("");

		const tenders = (r.payments || [])
			.map((p) => row(esc(p.mode_of_payment), money(p.amount)))
			.join("");

		return `<!doctype html>
<html><head><meta charset="utf-8"><title>${__("Provisional Receipt")}</title><style>
	body { width: 80mm; margin: 0; padding: 3mm; font-family: "Courier New", Courier, monospace;
	       font-size: 11px; line-height: 1.35; color: #000; }
	table { width: 100%; border-collapse: collapse; }
	td { vertical-align: top; padding: 0; }
	.rms-c { text-align: center; }
	.rms-r { text-align: right; white-space: nowrap; }
	.rms-hr { border-top: 1px dashed #000; margin: 5px 0; }
	.rms-outlet { font-size: 15px; font-weight: bold; }
	.rms-sub { font-size: 10px; color: #333; }
	.rms-mod { padding-left: 10px; font-size: 10px; }
	.rms-grand td { font-size: 14px; font-weight: bold; padding-top: 3px; }
	.rms-banner { border: 2px solid #000; padding: 4px; margin: 6px 0; text-align: center;
	              font-weight: bold; font-size: 12px; letter-spacing: 0.5px; }
	.rms-warn { font-size: 10px; text-align: center; margin-top: 2px; }
	@media print { body { width: 80mm; } }
</style></head><body>
<div class="rms-c">
	<div class="rms-outlet">${esc(r.outlet_name)}</div>
	<div class="rms-sub">${esc(r.company)}</div>
</div>

<div class="rms-banner">${__("PROVISIONAL RECEIPT")}<br>${__("NOT A TAX INVOICE")}</div>
<div class="rms-warn">${__(
			"Taken while this terminal was offline. The invoice number follows once it reconnects."
		)}</div>

<div class="rms-hr"></div>
<table>
	${row(__("Date"), esc(r.printed_at))}
	${row(__("Type"), esc(r.order_type))}
	${r.table ? row(__("Table"), esc(r.table)) : ""}
	${r.guest_count ? row(__("Guests"), esc(r.guest_count)) : ""}
	${row(__("Server"), esc(r.server))}
	${row(__("Ref"), esc((entry.payload && entry.payload.idempotency_key) || ""))}
</table>

<div class="rms-hr"></div>
<table>${lines}</table>

<div class="rms-hr"></div>
<table>
	${row(__("Net Total"), money(r.net_total))}
	${r.service_charge ? row(__("Service Charge"), money(r.service_charge)) : ""}
	${r.loyalty_amount ? row(__("Points Redeemed"), money(r.loyalty_amount)) : ""}
	${row(__("Total"), money(r.grand_total), "rms-grand")}
</table>

<div class="rms-hr"></div>
<table>
	${tenders}
	${r.change ? row(__("Change"), money(r.change)) : ""}
</table>

<div class="rms-hr"></div>
<div class="rms-c rms-sub">${__(
			"Keep this slip. A full invoice is issued when this order syncs."
		)}</div>
</body></html>`;
	}

	/** Render the provisional receipt into a hidden iframe and send it to the printer.
	 *
	 * An iframe rather than `window.open`: the popup blocker kills a window opened after
	 * an `await`, because the user gesture that authorised it has expired by then — and
	 * this runs in the catch block of a failed network call, which is always after an
	 * await. The frame is left in the DOM afterwards; removing it can abort the print job
	 * in Chromium, and it also gives the browser suite something to assert on.
	 */
	print_provisional_receipt(entry) {
		const previous = document.querySelector("iframe.rms-provisional-receipt");
		if (previous) previous.remove();

		const frame = document.createElement("iframe");
		frame.className = "rms-provisional-receipt";
		frame.setAttribute("aria-hidden", "true");
		frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;";
		document.body.appendChild(frame);

		const doc = frame.contentWindow.document;
		doc.open();
		doc.write(this.provisional_receipt_html(entry));
		doc.close();

		try {
			frame.contentWindow.focus();
			frame.contentWindow.print();
		} catch (e) {
			// Paper is best-effort; the slip is on screen in the frame either way, and a
			// throw here would swallow the "Saved Offline" message the cashier needs.
		}
		return frame;
	}

	print_receipt_in_browser(order) {
		// Opens the 80mm thermal format directly, bypassing the print preview so a
		// cashier is one click from paper.
		const url = frappe.urllib.get_full_url(
			"/printview?doctype=" +
				encodeURIComponent("RMS Order") +
				"&name=" +
				encodeURIComponent(order) +
				"&format=" +
				encodeURIComponent("RMS Thermal Receipt") +
				"&no_letterhead=1&trigger_print=1"
		);
		window.open(url, "_blank", "width=400,height=700");
	}

	reset_after_order() {
		this.cart = [];
		this.table = null;
		// The guest belongs to the bill that just closed, not to the next one.
		this.customer = null;
		this.loyalty = null;
		this.idempotency_key = null;
		// The bill being extended closed with it; the next cart is a new order again.
		this.adding_to = null;
		this.round_key = null;
		// Covers belong to the closed bill too: the next party is a different size, and
		// a count carried over is wrong in a way nobody sees until the report.
		this.guest_count = 2;
		this.render_table_slot();
		this.render_guest();
		this.render_cart();
		this.select_outlet(this.outlet);
	}

	destroy() {
		this.teardown_offline();
		this.stop_order_poll();
		// Unmount, or every visit to the page leaks a React root.
		if (this.unmount_react) {
			this.unmount_react();
			this.unmount_react = null;
		}
	}

	show_blocker(title, message, action, action_label) {
		// Replacing the body under a live React root detaches the tree without unmounting
		// it, and the orphan keeps its subscriptions and its timers.
		if (this.unmount_react) {
			this.unmount_react();
			this.unmount_react = null;
			this.react = false;
		}
		this.$body.html(`
			<div class="rms-blocker">
				<h4>${frappe.utils.escape_html(title)}</h4>
				<p>${frappe.utils.escape_html(message)}</p>
				<button class="btn btn-primary rms-blocker-action">${frappe.utils.escape_html(
					action_label
				)}</button>
			</div>
		`);
		this.page.main.find(".rms-blocker-action").on("click", action);
	}
};
