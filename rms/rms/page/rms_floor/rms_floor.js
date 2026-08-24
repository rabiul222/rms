// Copyright (c) 2026, rabiul737@gmail.com and contributors
// For license information, please see license.txt

frappe.provide("rms.floor");

//: Table surface height, and the band around it where the chairs sit. A table's
//: *width* varies with how many it seats — a 2-top and a 10-top must not occupy the
//: same footprint, because the room is what tells you where a large party can go.
const TOP_H = 74;
const SEAT_MARGIN = 32;

//: Chair glyph box. Taller than it is wide because a chair drawn from above is a back,
//: a seat and two legs — see CHAIR_SVG.
const CHAIR = 18;
const CHAIR_H = 22;
const CHAIR_GAP = 4;

//: Surface widths by capacity. Stepped rather than continuous so a room of mixed
//: tables still aligns instead of looking hand-placed.
const TOP_WIDTHS = [
	[2, 84],
	[4, 116],
	[6, 168],
	[8, 200],
	[Infinity, 232],
];

//: A chair seen from above: back, seat, two legs. Drawn rather than boxed because the
//: shape is what makes a room read as furniture at a glance — the single biggest
//: difference between this and a diagram of coloured rectangles. `currentColor` lets
//: the status drive it, so seating a party recolours table and chairs together.
const CHAIR_SVG = `<svg viewBox="0 0 18 22" width="18" height="22" aria-hidden="true">
	<rect x="3" y="0" width="12" height="8" rx="3" fill="currentColor"/>
	<rect x="2" y="9" width="14" height="5" rx="2" fill="currentColor"/>
	<rect x="3" y="14" width="3" height="8" rx="1.5" fill="currentColor"/>
	<rect x="12" y="14" width="3" height="8" rx="1.5" fill="currentColor"/>
</svg>`;

//: Footprint height. Positions are stored in these units, so changing the constants
//: above moves every previously arranged room — treat them as part of the data format.
const TABLE_SIZE = TOP_H + (CHAIR_H + CHAIR_GAP) * 2;

//: Drag positions snap to this. Free-form pixels let a room drift a degree out of
//: true over a few months of small corrections; a grid keeps it looking deliberate.
const GRID = 20;

frappe.pages["rms-floor"].on_page_load = function (wrapper) {
	const page = frappe.ui.make_app_page({
		parent: wrapper,
		title: __("Floor Plan"),
		single_column: true,
		hide_sidebar: true,
	});

	wrapper.rms_floor = new rms.floor.Controller(page);
};

frappe.pages["rms-floor"].on_page_hide = function (wrapper) {
	if (wrapper.rms_floor) wrapper.rms_floor.destroy();
};

rms.floor.Controller = class RMSFloorController {
	constructor(page) {
		this.page = page;
		this.outlet = null;
		this.outlets = [];
		this.areas = [];
		this.active_area = null;

		this.make_layout();
		this.load_outlets();
	}

	make_layout() {
		this.page.main.addClass("rms-floor");
		// Render into our own child, never into `main` directly: Frappe prepends
		// the .page-form container (where page.add_field renders) to main, and
		// main.html() would silently detach it along with the outlet picker.
		this.$body = $('<div class="rms-body"></div>').appendTo(this.page.main);
		this.$body.html(`
			<div class="rms-floor-shell">
				<div class="rms-floor-topbar">
					<div class="rms-area-bar"></div>
					<button class="btn btn-sm rms-arrange-toggle">${__("Arrange")}</button>
				</div>
				<div class="rms-floor-summary"></div>
				<div class="rms-floor-room">
					<div class="rms-floor-canvas"></div>
				</div>
				<div class="rms-floor-legend">
					${["Available", "Occupied", "Reserved", "Billed", "Dirty"]
						.map(
							(s) =>
								`<span class="rms-legend-item"><i class="rms-swatch rms-status-${s.toLowerCase()}"></i>${__(
									s
								)}</span>`
						)
						.join("")}
				</div>
			</div>
		`);

		this.$areas = this.page.main.find(".rms-area-bar");
		this.$canvas = this.page.main.find(".rms-floor-canvas");
		this.$room = this.page.main.find(".rms-floor-room");
		this.$summary = this.page.main.find(".rms-floor-summary");

		// Hand the room to React, and keep everything Frappe already does well: loading,
		// dialogs, realtime, permissions. React draws its own outlet picker in the
		// toolbar (see load_outlets). Mounting React as a leaf rather than taking the
		// page over is what lets the two coexist instead of the second being rebuilt.
		if (window.rms && rms.floor_ui && rms.floor_ui.mountFloor) {
			this.$body.empty();
			this.$react = $('<div class="rms-floor-react"></div>').appendTo(this.$body);
			this.unmount_react = rms.floor_ui.mountFloor(this.$react[0], this);
			this.react = true;
		}

		// Delegated handlers for the vanilla renderer only. React draws its own area
		// picker, Arrange button and drag, and calls back into this controller directly
		// — but its tables still carry `.rms-floor-table` as a test hook, so a delegated
		// listener on `page.main` catches the same click React already handled and opens
		// the actions dialog twice. Bind these only when React is not on screen.
		if (!this.react) {
			const me = this;
			this.page.main.on("click", ".rms-area-chip", function () {
				me.active_area = $(this).data("area");
				me.render_areas();
				me.render_tables();
			});

			this.page.main.on("click", ".rms-floor-table", function () {
				// While arranging, a tap is a grab, not a request to seat someone.
				if (me.arranging) return;
				me.open_table_actions($(this).data("table"));
			});

			this.page.main.on("click", ".rms-arrange-toggle", () => this.toggle_arrange());
			this.enable_dragging();
		}

		this.page.set_secondary_action(__("Refresh"), () => this.load_floor());
		this.page.set_primary_action(__("Waitlist"), () => this.open_waitlist(), "list");
		this.page.add_menu_item(__("Reservation Book"), () =>
			frappe.set_route("List", "RMS Reservation", { outlet: this.outlet })
		);
		this.page.add_menu_item(__("Print QR Cards"), () => this.print_qr_cards());
	}

	/** Open a print-ready sheet of QR cards, one per active table.
	 *
	 * Written into a new window rather than fetched as a URL because the sheet is a
	 * complete standalone document — it carries its own print stylesheet with millimetre
	 * card sizing, which is the part that decides whether the codes actually scan.
	 */
	async print_qr_cards() {
		if (!this.outlet) return;

		let html;
		try {
			const r = await frappe.call({
				method: "rms.api.printing.table_qr_sheet",
				args: { outlet: this.outlet },
				freeze: true,
				freeze_message: __("Building QR cards…"),
			});
			html = r.message;
		} catch (e) {
			return;
		}

		const win = window.open("", "_blank", "width=900,height=1000");
		if (!win) {
			frappe.msgprint({
				title: __("Popup Blocked"),
				indicator: "orange",
				message: __("Allow popups for this site to print QR cards."),
			});
			return;
		}

		win.document.open();
		win.document.write(html);
		win.document.close();
	}

	teardown() {
		if (!this.handler) return;
		frappe.realtime.off("rms_table_status_changed", this.handler);
		frappe.realtime.off("rms_table_transferred", this.handler);
		this.handler = null;
	}

	/** Leaving the page for good.
	 *
	 * Separate from `teardown()` because `subscribe()` calls that to re-bind realtime,
	 * and the drag handlers live on `document` — unbinding them there would kill
	 * dragging the first time the floor refreshed, and leaving them bound would run a
	 * mousemove handler on every other Desk page.
	 */
	destroy() {
		this.teardown();
		$(document).off(".rmsfloor");
		// Unmount, or every visit to the page leaks a React root.
		if (this.unmount_react) {
			this.unmount_react();
			this.unmount_react = null;
		}
	}

	subscribe() {
		this.teardown();
		this.handler = () => this.load_floor();
		frappe.realtime.on("rms_table_status_changed", this.handler);
		frappe.realtime.on("rms_table_transferred", this.handler);
	}

	async load_outlets() {
		const outlets = await frappe.db.get_list("RMS Restaurant Outlet", {
			filters: { is_active: 1 },
			fields: ["name", "outlet_name"],
			limit: 100,
		});

		if (!outlets.length) {
			this.$canvas.html(`<div class="rms-empty">${__("No active outlet.")}</div>`);
			return;
		}

		this.outlets = outlets;

		// React draws the picker inside the toolbar, same as the KDS and the orders
		// board. Frappe's `.page-form` band put a grey Desk select on a line of its
		// own above the room, in a different visual language to everything under it.
		if (this.react) {
			this.page.wrapper.find(".page-form").hide();
			this.set_outlet(outlets[0].name);
			return;
		}

		this.outlet_field = this.page.add_field({
			fieldname: "outlet",
			label: __("Outlet"),
			fieldtype: "Select",
			options: outlets.map((o) => ({ label: o.outlet_name, value: o.name })),
			change: () => {
				this.outlet = this.outlet_field.get_value();
				this.active_area = null;
				this.subscribe();
				this.load_floor();
			},
		});

		this.outlet_field.set_value(outlets[0].name);
	}

	set_outlet(outlet) {
		this.outlet = outlet;
		// A room belongs to its outlet: keeping the area selected across a switch would
		// leave the board pointing at an area the new outlet does not have.
		this.active_area = null;
		this.subscribe();
		this.load_floor();
	}

	async load_floor() {
		if (!this.outlet) return;

		const r = await frappe.call({
			method: "rms.api.table.get_floor_plan",
			args: { outlet: this.outlet },
		});

		this.areas = r.message || [];
		if (!this.active_area && this.areas.length) this.active_area = this.areas[0].name;

		// React owns the room when it mounted; pushing to it replaces the vanilla
		// renderers rather than running both, which would write into detached nodes.
		if (this.react) {
			this.push_state();
			return;
		}

		this.render_areas();
		this.render_tables();
	}

	push_state() {
		if (!this.onState) return;
		this.onState({
			outlet: this.outlet,
			outlets: this.outlets,
			areas: this.areas,
		});
	}

	/** Arranging is deliberately a mode you switch into.
	 *
	 * During service a tap on a table means "seat this party" or "print the bill". If
	 * dragging were always live, a waiter resting a thumb on the screen would rearrange
	 * the room, and the layout would rot within a shift.
	 */
	toggle_arrange() {
		this.arranging = !this.arranging;
		this.$body.toggleClass("rms-arranging", this.arranging);
		this.page.main
			.find(".rms-arrange-toggle")
			.toggleClass("btn-primary", this.arranging)
			.text(this.arranging ? __("Done") : __("Arrange"));

		if (!this.arranging && this.dirty_layout) this.save_layout();
	}

	enable_dragging() {
		const me = this;
		let dragging = null;

		const point = (e) => {
			const t = e.touches && e.touches[0];
			return { x: t ? t.clientX : e.clientX, y: t ? t.clientY : e.clientY };
		};

		const start = function (e) {
			if (!me.arranging) return;
			e.preventDefault();
			const $el = $(this);
			const p = point(e.originalEvent || e);
			dragging = {
				$el,
				table: $el.data("table"),
				// Offset from the table's own corner, so it does not jump under the finger.
				dx: p.x - $el.offset().left,
				dy: p.y - $el.offset().top,
			};
			$el.addClass("rms-dragging");
		};

		const move = (e) => {
			if (!dragging) return;
			e.preventDefault();
			const p = point(e.originalEvent || e);
			const origin = me.$canvas.offset();
			const raw_x = p.x - origin.left - dragging.dx;
			const raw_y = p.y - origin.top - dragging.dy;
			// Snap, and never let a table be dragged off the top-left into nothing.
			const x = Math.max(0, Math.round(raw_x / GRID) * GRID);
			const y = Math.max(0, Math.round(raw_y / GRID) * GRID);
			dragging.$el.css({ left: `${x}px`, top: `${y}px` });
			dragging.pos = { x, y };
		};

		const end = () => {
			if (!dragging) return;
			dragging.$el.removeClass("rms-dragging");
			if (dragging.pos) {
				const t = me.current_tables().find((x) => x.name === dragging.table);
				if (t) {
					t.pos_x = dragging.pos.x;
					t.pos_y = dragging.pos.y;
					me.dirty_layout = true;
				}
			}
			dragging = null;
		};

		this.page.main.on("mousedown touchstart", ".rms-floor-table", start);
		$(document).on("mousemove.rmsfloor touchmove.rmsfloor", move);
		$(document).on("mouseup.rmsfloor touchend.rmsfloor", end);
	}

	current_tables() {
		const area = this.areas.find((a) => a.name === this.active_area);
		return (area && area.tables) || [];
	}

	async save_layout() {
		const layout = this.current_tables().map((t) => ({
			table: t.name,
			pos_x: t.pos_x || 0,
			pos_y: t.pos_y || 0,
		}));

		try {
			await frappe.call({
				method: "rms.api.table.save_floor_layout",
				args: { layout: JSON.stringify(layout) },
			});
			this.dirty_layout = false;
			frappe.show_alert({ message: __("Layout saved."), indicator: "green" });
		} catch (e) {
			// Keep `dirty_layout` set so switching out of Arrange again retries rather
			// than silently discarding the manager's work.
			frappe.show_alert({ message: __("Could not save layout."), indicator: "red" });
		}
	}

	render_areas() {
		this.$areas.html(
			this.areas
				.map(
					(a) =>
						`<button class="btn btn-sm rms-area-chip ${
							a.name === this.active_area ? "btn-primary" : "btn-default"
						}" data-area="${frappe.utils.escape_html(
							a.name
						)}">${frappe.utils.escape_html(
							a.area_name
						)} <span class="rms-area-count">${a.tables.length}</span></button>`
				)
				.join("")
		);
	}

	/** Where a table sits in the room.
	 *
	 * `pos_x`/`pos_y` have always been stored and returned by the API; the old render
	 * threw them away and laid every table out in a CSS grid, which is why this screen
	 * was a list of circles rather than a floor plan. A floor plan earns its keep by
	 * resembling the actual room — that is the whole reason staff can find table 12 by
	 * looking at where table 12 is.
	 *
	 * Tables that have never been arranged fall back to a tidy grid so an outlet that
	 * has not touched the layout still gets something sensible; those computed positions
	 * are what get saved the first time a manager drags anything.
	 */
	table_positions(tables) {
		const room_w = Math.max(600, (this.$room && this.$room.width()) || 900) - GRID * 2;
		let x = GRID;
		let y = GRID;

		return tables.map((t) => {
			if (t.pos_x || t.pos_y) return { x: t.pos_x || 0, y: t.pos_y || 0 };

			const shape = (t.shape || "round").toLowerCase();
			const w = this.table_top_width(cint(t.seating_capacity) || 0, shape) + SEAT_MARGIN * 2;

			// Wrap on the room's real width. Tables are no longer a uniform size, so a
			// fixed columns-per-row would either clip the wide ones or strand the small.
			if (x > GRID && x + w > room_w) {
				x = GRID;
				y += TABLE_SIZE + GRID;
			}
			const pos = { x, y };
			x += w + GRID;
			return pos;
		});
	}

	render_summary(tables) {
		const by_status = (s) => tables.filter((t) => (t.status || "").toLowerCase() === s).length;
		const seated = tables
			.filter((t) => t.order)
			.reduce((n, t) => n + (t.order.guest_count || 0), 0);
		const open_value = tables
			.filter((t) => t.order)
			.reduce((n, t) => n + flt(t.order.grand_total), 0);

		// What a host actually scans for between parties: can I seat someone, who is
		// still eating, and how much money is sitting on the floor unpaid.
		const stats = [
			{ label: __("Free"), value: by_status("available"), cls: "rms-stat-free" },
			{ label: __("Occupied"), value: by_status("occupied"), cls: "rms-stat-busy" },
			{ label: __("Reserved"), value: by_status("reserved"), cls: "" },
			{ label: __("Guests"), value: seated, cls: "" },
			{ label: __("Open Bills"), value: format_currency(open_value), cls: "" },
		];

		this.$summary.html(
			stats
				.map(
					(s) =>
						`<div class="rms-stat ${s.cls}">
							<div class="rms-stat-value">${s.value}</div>
							<div class="rms-stat-label">${s.label}</div>
						</div>`
				)
				.join("")
		);
	}

	/** How long this party has been sitting, as something that fits inside a table.
	 *
	 * Not `frappe.datetime.comment_when`: that returns an HTML `<span>`, so escaping it
	 * printed the markup as text inside the table, and *not* escaping it would mean
	 * trusting a helper with markup in a loop. A plain "1h 20m" is also what a host
	 * actually wants — "3 hours ago" is a blog timestamp, not a table turn.
	 */
	seated_for(occupied_since) {
		if (!occupied_since) return "";
		const mins = Math.max(
			0,
			Math.round(
				frappe.datetime.get_diff(frappe.datetime.now_datetime(), occupied_since) * 24 * 60
			)
		);
		if (mins < 60) return `${mins}m`;
		return `${Math.floor(mins / 60)}h ${mins % 60}m`;
	}

	/** Draw the chairs around a table.
	 *
	 * This is the difference between a diagram of a room and a list of circles: a host
	 * counts covers by looking at seats, not by reading the words "4 seats". It also
	 * makes a 2-top and an 8-top distinguishable at a glance from across the pass,
	 * which is the question being asked when someone walks in.
	 *
	 * Filled chairs are covers actually sat in, outlined ones are free seats. That
	 * answers "is this big enough for the party at the door" and "is it already full" in
	 * one look, instead of reading two numbers and subtracting.
	 */
	table_top_width(seats, shape) {
		if (shape === "round") return TOP_H;
		return TOP_WIDTHS.find(([max]) => (cint(seats) || 0) <= max)[1];
	}

	/** "Table #7" for a bare number, but "T1" or "Patio 3" left alone.
	 *
	 * Blindly prefixing produced "Table #T1", which is how you can tell a label was
	 * written against a mock-up whose tables all happened to be numbered 1..12.
	 */
	table_label(number) {
		const raw = String(number == null ? "" : number);
		const safe = frappe.utils.escape_html(raw);
		return /^\d+$/.test(raw.trim()) ? `${__("Table")} #${safe}` : safe;
	}

	render_chairs(seats, shape, taken) {
		const n = Math.max(0, Math.min(cint(seats) || 0, 16));
		if (!n) return "";

		const seated = Math.max(0, Math.min(cint(taken) || 0, n));
		const width = this.table_top_width(n, shape);
		const cx = SEAT_MARGIN + width / 2;
		const cy = TABLE_SIZE / 2;
		const chairs = [];
		let placed = 0;

		const place = (x, y, rotation) => {
			const cls = placed++ < seated ? "rms-chair rms-chair-taken" : "rms-chair";
			chairs.push(
				`<span class="${cls}" style="left:${x - CHAIR / 2}px; top:${
					y - CHAIR_H / 2
				}px; transform:rotate(${rotation}deg)">${CHAIR_SVG}</span>`
			);
		};

		if (shape === "round") {
			const offset = TOP_H / 2 + CHAIR_GAP + CHAIR_H / 2;
			for (let i = 0; i < n; i++) {
				// First chair at the top, so a 2-top or 4-top squares up to the room
				// rather than sitting at an arbitrary rotation.
				const angle = -90 + (360 / n) * i;
				const rad = (angle * Math.PI) / 180;
				place(cx + offset * Math.cos(rad), cy + offset * Math.sin(rad), angle + 90);
			}
			return chairs.join("");
		}

		// One chair at each end once a table is big enough to have heads, the rest split
		// along the long sides — how a table is actually laid, and what makes a 6-top
		// read as 3-and-3 with someone at each end.
		const ends = n >= 6 ? 2 : 0;
		const along = n - ends;
		const top_n = Math.ceil(along / 2);
		const bottom_n = along - top_n;
		const edge = TOP_H / 2 + CHAIR_GAP + CHAIR_H / 2;

		const spread = (count, fn) => {
			for (let i = 0; i < count; i++) fn(SEAT_MARGIN + (width * (i + 1)) / (count + 1));
		};

		spread(top_n, (x) => place(x, cy - edge, 0));
		spread(bottom_n, (x) => place(x, cy + edge, 180));

		if (ends) {
			const side = width / 2 + CHAIR_GAP + CHAIR_H / 2;
			place(cx - side, cy, 90);
			place(cx + side, cy, -90);
		}

		return chairs.join("");
	}

	render_tables() {
		const area = this.areas.find((a) => a.name === this.active_area);
		if (!area || !area.tables.length) {
			this.$summary.empty();
			this.$canvas.html(`<div class="rms-empty">${__("No tables in this area.")}</div>`);
			return;
		}

		this.render_summary(area.tables);

		let max_x = 0;
		let max_y = 0;
		const positions = this.table_positions(area.tables);

		const html = area.tables
			.map((t, i) => {
				const order = t.order;
				const since = this.seated_for(t.occupied_since);
				const booking = t.upcoming_reservation;
				const pos = positions[i];
				const shape = (t.shape || "round").toLowerCase();
				const seats = cint(t.seating_capacity) || 0;
				const width = this.table_top_width(seats, shape);
				const cell_w = width + SEAT_MARGIN * 2;

				max_x = Math.max(max_x, pos.x + cell_w);
				max_y = Math.max(max_y, pos.y + TABLE_SIZE);

				// Covers on the table right now, which is what fills the chairs. Falls back
				// to the booked party size so a reserved table shows the shape of what is
				// coming rather than reading as empty.
				const taken = order
					? cint(order.guest_count)
					: booking
					? cint(booking.party_size)
					: 0;

				// One line under the label, always a *time*: how long this party has been
				// down, or when the next booking walks in. Money lives in the summary bar —
				// a host seating people thinks in minutes, not takings.
				let meta = "";
				if (order && since) meta = since;
				else if (booking)
					meta = frappe.datetime
						.str_to_user(booking.reservation_datetime)
						.split(" ")
						.slice(1)
						.join(" ");

				return `
					<div class="rms-floor-table rms-status-${t.status.toLowerCase()} rms-shape-${shape}"
						data-table="${frappe.utils.escape_html(t.name)}"
						style="left:${pos.x}px; top:${pos.y}px; width:${cell_w}px;">
						${this.render_chairs(seats, shape, taken)}
						<div class="rms-ft-top" style="width:${width}px">
							<div class="rms-ft-name">${this.table_label(t.table_number)}</div>
							<div class="rms-ft-covers">
								<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 8a3 3 0 100-6 3 3 0 000 6zm0 1.5c-2.7 0-5 1.4-5 3.1V14h10v-1.4c0-1.7-2.3-3.1-5-3.1z"/></svg>${taken}/${seats}
							</div>
							${meta ? `<div class="rms-ft-clock">${frappe.utils.escape_html(meta)}</div>` : ""}
						</div>
					</div>`;
			})
			.join("");

		this.$canvas.html(html);
		// The canvas has to be at least as big as the furthest table or the room clips
		// a table someone dragged to the far corner.
		this.$canvas.css({ "min-width": `${max_x + GRID}px`, "min-height": `${max_y + GRID}px` });
	}

	find_table(name) {
		for (const area of this.areas) {
			const t = area.tables.find((x) => x.name === name);
			if (t) return t;
		}
		return null;
	}

	open_table_actions(name) {
		const table = this.find_table(name);
		if (!table) return;

		const d = new frappe.ui.Dialog({
			title: `${__("Table")} ${table.table_number} — ${__(table.status)}`,
			fields: [{ fieldtype: "HTML", fieldname: "actions" }],
		});

		const buttons = [];

		if (table.current_active_order) {
			// Payment lives on the till, not here: the drawer, the shift and the keypad are
			// all there. The floor plan only says which bill to open.
			buttons.push({
				label: __("Pay Bill"),
				cls: "btn-primary",
				action: () => {
					frappe.route_options = { settle_order: table.current_active_order };
					frappe.set_route("rms-pos");
				},
			});
			buttons.push({
				label: __("Add Items"),
				cls: "btn-default",
				action: () => {
					frappe.route_options = { add_to_order: table.current_active_order };
					frappe.set_route("rms-pos");
				},
			});
			buttons.push({
				label: __("Split Bill"),
				cls: "btn-default",
				action: () => {
					frappe.route_options = { split_order: table.current_active_order };
					frappe.set_route("rms-pos");
				},
			});
			buttons.push({
				label: __("Open Order"),
				cls: "btn-default",
				action: () => frappe.set_route("Form", "RMS Order", table.current_active_order),
			});
			buttons.push({
				label: __("Transfer Table"),
				cls: "btn-default",
				action: () => this.open_transfer_dialog(table),
			});
		} else if (table.status === "Available") {
			buttons.push({
				label: __("Start Order"),
				cls: "btn-primary",
				action: () => frappe.set_route("rms-pos"),
			});
		}

		if (table.status === "Dirty") {
			buttons.push({
				label: __("Mark Available"),
				cls: "btn-success",
				action: () => this.set_status(table.name, "Available"),
			});
		}

		if (table.upcoming_reservation) {
			buttons.push({
				label: __("Seat {0}", [table.upcoming_reservation.guest_name]),
				cls: "btn-success",
				action: () => this.seat_reservation(table.upcoming_reservation.name),
			});
			buttons.push({
				label: __("Cancel Reservation"),
				cls: "btn-default",
				action: () => this.cancel_reservation(table.upcoming_reservation.name),
			});
		}

		if (!table.current_active_order) {
			buttons.push({
				label: __("New Reservation"),
				cls: "btn-default",
				action: () => this.open_reserve_dialog(table),
			});
		}

		if (table.status === "Reserved" && !table.upcoming_reservation) {
			// Status set by hand, or the booking has already passed out of the horizon.
			buttons.push({
				label: __("Mark Available"),
				cls: "btn-default",
				action: () => this.set_status(table.name, "Available"),
			});
		}

		d.fields_dict.actions.$wrapper.html(
			`<div class="rms-table-actions">${buttons
				.map(
					(b, i) =>
						`<button class="btn ${b.cls} btn-block rms-ta" data-i="${i}">${b.label}</button>`
				)
				.join("")}</div>`
		);

		d.fields_dict.actions.$wrapper.on("click", ".rms-ta", (e) => {
			d.hide();
			buttons[$(e.currentTarget).data("i")].action();
		});

		d.show();
	}

	open_reserve_dialog(table) {
		const d = new frappe.ui.Dialog({
			title: __("Reserve Table {0}", [table.table_number]),
			fields: [
				{ fieldname: "guest_name", label: __("Guest Name"), fieldtype: "Data", reqd: 1 },
				{ fieldname: "contact_mobile", label: __("Mobile"), fieldtype: "Data", reqd: 1 },
				{ fieldtype: "Column Break" },
				{
					fieldname: "party_size",
					label: __("Party Size"),
					fieldtype: "Int",
					reqd: 1,
					default: table.seating_capacity,
				},
				{
					fieldname: "reservation_datetime",
					label: __("Reserved For"),
					fieldtype: "Datetime",
					reqd: 1,
					// `frappe.datetime` only offers add_days / add_months — there is no
					// add_minutes — so go through moment, which is what those helpers
					// use anyway. Same string format in and out, so no tz conversion.
					default: moment(frappe.datetime.now_datetime())
						.add(60, "minutes")
						.format("YYYY-MM-DD HH:mm:ss"),
				},
				{
					fieldname: "duration_minutes",
					label: __("Duration (min)"),
					fieldtype: "Int",
					default: 90,
				},
				{ fieldtype: "Section Break" },
				{
					fieldname: "special_requests",
					label: __("Special Requests"),
					fieldtype: "Small Text",
				},
			],
			primary_action_label: __("Book"),
			primary_action: async (values) => {
				d.hide();
				try {
					await frappe.call({
						method: "rms.api.reservation.create_reservation",
						args: Object.assign({ outlet: this.outlet, table: table.name }, values),
						freeze: true,
					});
					frappe.show_alert({ message: __("Table booked"), indicator: "green" });
				} finally {
					this.load_floor();
				}
			},
		});
		d.show();
	}

	async seat_reservation(reservation) {
		await frappe.call({
			method: "rms.api.reservation.seat_reservation",
			args: { reservation },
			freeze: true,
		});
		frappe.show_alert({ message: __("Guest seated"), indicator: "green" });
		this.load_floor();
	}

	cancel_reservation(reservation) {
		frappe.prompt(
			[{ fieldname: "reason", label: __("Reason"), fieldtype: "Small Text" }],
			async (values) => {
				await frappe.call({
					method: "rms.api.reservation.cancel_reservation",
					args: { reservation, reason: values.reason },
					freeze: true,
				});
				this.load_floor();
			},
			__("Cancel Reservation"),
			__("Confirm")
		);
	}

	async open_waitlist() {
		const r = await frappe.call({
			method: "rms.api.reservation.get_waitlist",
			args: { outlet: this.outlet },
			freeze: true,
		});

		const queue = r.message || [];
		const rows = queue.length
			? queue
					.map(
						(g) => `
				<tr>
					<td>${g.position || "—"}</td>
					<td>${frappe.utils.escape_html(g.guest_name)}</td>
					<td>${g.party_size}</td>
					<td>${__(g.status)}</td>
					<td>${frappe.datetime.comment_when(g.joined_at, true)}</td>
					<td class="text-right">
						${
							g.status === "Waiting"
								? `<button class="btn btn-xs btn-default rms-wl-notify" data-entry="${frappe.utils.escape_html(
										g.name
								  )}">${__("Notify")}</button>`
								: ""
						}
						<button class="btn btn-xs btn-danger rms-wl-remove" data-entry="${frappe.utils.escape_html(
							g.name
						)}">${__("Left")}</button>
					</td>
				</tr>`
					)
					.join("")
			: `<tr><td colspan="6" class="text-muted text-center">${__(
					"Nobody waiting."
			  )}</td></tr>`;

		const d = new frappe.ui.Dialog({
			title: __("Waitlist"),
			size: "large",
			fields: [
				{
					fieldtype: "HTML",
					options: `
					<table class="table table-condensed rms-waitlist-table">
						<thead><tr>
							<th>#</th><th>${__("Guest")}</th><th>${__("Party")}</th>
							<th>${__("Status")}</th><th>${__("Waiting")}</th><th></th>
						</tr></thead>
						<tbody>${rows}</tbody>
					</table>`,
				},
			],
			primary_action_label: __("Add Guest"),
			primary_action: () => {
				d.hide();
				this.open_add_waitlist_dialog();
			},
		});

		d.$wrapper.on("click", ".rms-wl-notify", async (e) => {
			await frappe.call({
				method: "rms.api.reservation.notify_waitlist_guest",
				args: { entry: $(e.currentTarget).data("entry") },
			});
			d.hide();
			this.open_waitlist();
		});

		d.$wrapper.on("click", ".rms-wl-remove", async (e) => {
			await frappe.call({
				method: "rms.api.reservation.remove_from_waitlist",
				args: { entry: $(e.currentTarget).data("entry") },
			});
			d.hide();
			this.open_waitlist();
		});

		d.show();
	}

	open_add_waitlist_dialog() {
		const d = new frappe.ui.Dialog({
			title: __("Add to Waitlist"),
			fields: [
				{ fieldname: "guest_name", label: __("Guest Name"), fieldtype: "Data", reqd: 1 },
				{ fieldname: "contact_mobile", label: __("Mobile"), fieldtype: "Data" },
				{
					fieldname: "party_size",
					label: __("Party Size"),
					fieldtype: "Int",
					reqd: 1,
					default: 2,
				},
				{
					fieldname: "quoted_wait_minutes",
					label: __("Quoted Wait (min)"),
					fieldtype: "Int",
					default: 20,
				},
			],
			primary_action_label: __("Add"),
			primary_action: async (values) => {
				d.hide();
				await frappe.call({
					method: "rms.api.reservation.add_to_waitlist",
					args: Object.assign({ outlet: this.outlet }, values),
					freeze: true,
				});
				this.open_waitlist();
			},
		});
		d.show();
	}

	async set_status(table, status) {
		await frappe.call({
			method: "rms.api.table.update_table_status",
			args: { table, status },
			freeze: true,
		});
		this.load_floor();
	}

	async open_transfer_dialog(table) {
		const candidates = [];
		this.areas.forEach((a) =>
			a.tables.forEach((t) => {
				if (t.name !== table.name && !t.current_active_order) {
					candidates.push({
						label: `${a.area_name} — ${t.table_number}`,
						value: t.name,
					});
				}
			})
		);

		if (!candidates.length) {
			frappe.msgprint(__("No free table to transfer to."));
			return;
		}

		const d = new frappe.ui.Dialog({
			title: __("Transfer Table {0}", [table.table_number]),
			fields: [
				{
					fieldname: "to_table",
					label: __("Move To"),
					fieldtype: "Select",
					options: candidates,
					reqd: 1,
				},
			],
			primary_action_label: __("Transfer"),
			primary_action: async (values) => {
				d.hide();
				await frappe.call({
					method: "rms.api.table.transfer_table",
					args: { order: table.current_active_order, to_table: values.to_table },
					freeze: true,
				});
				frappe.show_alert({ message: __("Table transferred"), indicator: "green" });
				this.load_floor();
			},
		});
		d.show();
	}
};
