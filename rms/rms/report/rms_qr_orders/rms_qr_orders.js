// Copyright (c) 2026, rabiul737@gmail.com and contributors
// For license information, please see license.txt

/* The QR channel, with the wait time made impossible to miss.
 *
 * Two rows on this report look identical in a plain table and mean opposite things: an
 * order approved after four minutes is fine, and one that has been sitting unapproved for
 * four minutes is a guest staring at their phone. So `Waited` carries the emphasis rather
 * than the row — a tinted row would fight the outcome pill beside it, the same reasoning
 * `RMS Active Orders` records for its Age column.
 *
 * Every row carries its own actions, the same arrangement `RMS Active Orders` uses: the
 * buttons are drawn by `formatter` into the Actions cell and handled by one delegated
 * listener on the page wrapper, because a datatable re-renders its cells on every sort,
 * filter and refresh and anything bound to a button directly is lost the first time the
 * user sorts a column.
 *
 * Two managers pressing Accept on the same order is safe rather than merely unlikely:
 * `accept_guest_order` returns `duplicate: true` for an order already submitted or already
 * merged, so the second press adds nothing and cooks nothing twice.
 *
 * None of the buttons do the work here. Pay hands the order to the till, which is where
 * the shift, the drawer and the tender keypad live; this report stays read-only.
 */

//: Which buttons a row gets. `can_approve` and `can_settle` are computed server-side
//: against the same rules the API guards itself with, rather than re-derived from outcome.
function actions_for(row) {
	const actions = [{ act: "open", label: __("Open"), cls: "btn-default" }];

	if (cint(row.can_approve)) {
		actions.push({ act: "accept", label: __("Accept"), cls: "btn-primary" });
		actions.push({ act: "reject", label: __("Turn down"), cls: "btn-danger" });
	}

	if (cint(row.can_settle)) {
		actions.push({ act: "pay", label: __("Pay"), cls: "btn-default" });
	}

	if (row.sales_invoice) {
		actions.push({ act: "receipt", label: __("Receipt"), cls: "btn-default" });
	}

	return actions;
}

//: Outcome colours. Tied to what happened rather than to the brand palette, and matched to
//: the board: violet is waiting-on-a-human there too.
const OUTCOME_COLOUR = {
	"Awaiting Approval": "purple",
	Accepted: "green",
	Merged: "blue",
	"Turned Down": "red",
};

//: `frappe.call` resolves a jQuery-style thenable, not a native Promise: `.then()`
//: hands back an object with no `.finally`, so chaining one throws
//: "frappe.call(...).then(...).finally is not a function" — inside a click handler, where
//: nothing surfaces it. The button worked, the server did the work, and the grid sat there
//: showing the row exactly as it was.
//:
//: `await` inside `try/finally` is the shape that works on a thenable, and it is what
//: `rms_orders.js` already uses for the same two calls.
const refresh_report = () => frappe.query_report && frappe.query_report.refresh();

frappe.query_reports["RMS QR Orders"] = {
	filters: [
		{
			fieldname: "outlet",
			label: __("Outlet"),
			fieldtype: "Link",
			options: "RMS Restaurant Outlet",
			reqd: 1,
			//: `outlet` is mandatory, so without a default the report opens dead — see
			//: rms/public/js/rms_report_filters.bundle.js. `ensure_outlet` in `onload` is
			//: the fallback; there must not be a second `onload` key in this object or one
			//: of them is silently dropped.
			default: window.rms?.reports?.default_outlet(),
			get_data: () => [],
		},
		// Dated by default, unlike RMS Active Orders. That report exists to find the one
		// forgotten bill and must not hide it behind a range; this one is a history of a
		// channel, and its whole point is the trend.
		{
			fieldname: "from_date",
			label: __("From Date"),
			fieldtype: "Date",
			default: frappe.datetime.add_days(frappe.datetime.get_today(), -7),
		},
		{
			fieldname: "to_date",
			label: __("To Date"),
			fieldtype: "Date",
			default: frappe.datetime.get_today(),
		},
		{
			fieldname: "outcome",
			label: __("Outcome"),
			fieldtype: "Select",
			options: ["", "Awaiting Approval", "Accepted", "Merged", "Turned Down"].join("\n"),
		},
		{
			fieldname: "dining_table",
			label: __("Table"),
			fieldtype: "Link",
			options: "RMS Dining Table",
			get_query: () => {
				const outlet = frappe.query_report.get_filter_value("outlet");
				return { filters: outlet ? { outlet } : {} };
			},
		},
		{
			fieldname: "qr_decided_by",
			label: __("Decided By"),
			fieldtype: "Link",
			options: "User",
		},
	],

	formatter(value, row, column, data, default_formatter) {
		if (column.fieldname === "actions") {
			return `<div class="rms-row-actions">${actions_for(data)
				.map(
					(a) =>
						`<button type="button" class="btn btn-xs ${a.cls} rms-qr-action"
							data-act="${a.act}" data-order="${frappe.utils.escape_html(data.name)}"
						>${a.label}</button>`
				)
				.join("")}</div>`;
		}

		const formatted = default_formatter(value, row, column, data);

		if (column.fieldname === "outcome") {
			const colour = OUTCOME_COLOUR[data.outcome] || "gray";
			return `<span class="indicator-pill ${colour}">${frappe.utils.escape_html(
				__(data.outcome || "")
			)}</span>`;
		}

		if (column.fieldname === "pending_items" && cint(data.pending_items)) {
			return `<span class="rms-row-late">${formatted}</span>`;
		}

		if (column.fieldname === "waited_minutes") {
			// Null, not zero. An outlet on `Menu + Ordering` never gated the order, so
			// there was no wait to measure — printing "0" there would read as instant
			// approval and quietly flatter the average beside it.
			if (data.waited_minutes === null || data.waited_minutes === undefined) {
				return `<span class="text-muted">${__("not gated")}</span>`;
			}
			if (cint(data.is_waiting)) {
				return `<span class="rms-row-late">${formatted} ${__("and counting")}</span>`;
			}
			if (cint(data.is_slow)) {
				return `<span class="rms-row-late">${formatted}</span>`;
			}
		}

		return formatted;
	},

	// Buttons do not fit the 33px default; the row clips them to a sliver.
	get_datatable_options(options) {
		return Object.assign(options, { cellHeight: 46 });
	},

	onload(report) {
		window.rms?.reports?.ensure_outlet(report);

		// Namespaced and cleared first: `onload` runs again on every return to this report,
		// and a second binding on the same persistent wrapper would fire the endpoint once
		// per previous visit.
		report.page.wrapper.off("click.rmsqr").on("click.rmsqr", ".rms-qr-action", (e) => {
			e.preventDefault();
			e.stopPropagation();

			const $btn = $(e.currentTarget);
			const order = String($btn.data("order"));

			switch (String($btn.data("act"))) {
				case "open":
					frappe.set_route("Form", "RMS Order", order);
					break;

				case "accept":
					(async () => {
						try {
							const r = await frappe.call({
								method: "rms.api.pos.accept_guest_order",
								args: { order },
								freeze: true,
								freeze_message: __("Accepting…"),
							});
							const m = (r && r.message) || {};
							frappe.show_alert({
								message: m.merged_into
									? __("Added to {0}", [m.merged_into])
									: __("Order {0} accepted", [m.order_id || order]),
								indicator: "green",
							});
						} finally {
							// Either way. A throw here is usually "someone else already took
							// it", and leaving the stale row on screen invites a second go.
							refresh_report();
						}
					})();
					break;

				case "reject":
					frappe.prompt(
						[
							{
								fieldname: "reason",
								fieldtype: "Small Text",
								label: __("Why?"),
								reqd: 1,
								description: __(
									"Recorded on the order and shown in the Reason column. The guest is told to speak to staff."
								),
							},
						],
						async (values) => {
							try {
								await frappe.call({
									method: "rms.api.pos.reject_guest_order",
									args: { order, reason: values.reason },
									freeze: true,
									freeze_message: __("Turning down…"),
								});
								frappe.show_alert({
									message: __("Order turned down"),
									indicator: "orange",
								});
							} finally {
								refresh_report();
							}
						},
						__("Turn down order {0}?", [order]),
						__("Turn down")
					);
					break;

				case "pay":
					frappe.route_options = { settle_order: order };
					frappe.set_route("rms-pos");
					break;

				case "receipt":
					frappe
						.call({
							method: "rms.api.printing.print_receipt",
							args: { order },
							freeze: true,
							freeze_message: __("Printing…"),
						})
						.then((r) => {
							if (r.message && r.message.printed) {
								frappe.show_alert({
									message: __("Sent to the printer"),
									indicator: "green",
								});
								return;
							}
							// No thermal printer, or it is unreachable: the server-rendered
							// receipt still has to reach paper somehow.
							window.open(
								frappe.urllib.get_full_url(
									`/api/method/frappe.utils.print_format.download_pdf?doctype=RMS Order&name=${encodeURIComponent(
										order
									)}&format=RMS Thermal Receipt&no_letterhead=1`
								),
								"_blank"
							);
						});
					break;
			}
		});
	},
};
