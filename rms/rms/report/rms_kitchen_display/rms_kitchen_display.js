// Copyright (c) 2026, rabiul737@gmail.com and contributors
// For license information, please see license.txt

/* Kitchen tickets as a work queue, with each row's actions on the row.
 *
 * The buttons are rendered by `formatter` into the Actions cell and handled by one
 * delegated listener on the page wrapper — a datatable re-renders its cells on every
 * sort, filter and refresh, so anything bound to a button directly is lost the first
 * time the user sorts a column.
 *
 * None of them do the work here. Start, Ready, Recall and Bump all go through
 * `rms.api.kds`, the same endpoints the KDS board calls, so the legal-transition guard
 * and the permission check stay in one place; Chit reprints through `rms.api.printing`.
 * This report never writes to a ticket itself.
 */

//: Which buttons a row gets. `next_status`, `can_bump` and `can_recall` are computed
//: server-side against `ALLOWED_TRANSITIONS`, the same table the API guards itself with,
//: rather than being re-derived from status here.
const ADVANCE_LABELS = {
	Preparing: { label: __("Start"), cls: "btn-primary" },
	Ready: { label: __("Ready"), cls: "btn-primary" },
	Bumped: { label: __("Bump"), cls: "btn-success" },
};

const REPORT_STYLE_ID = "rms-kitchen-display-report-style";

function install_report_styles(report) {
	report.page.wrapper.addClass("rms-kds-report");
	if (document.getElementById(REPORT_STYLE_ID)) return;

	$(`<style id="${REPORT_STYLE_ID}">
		.rms-kds-report .report-summary {
			border: 1px solid #e2e8f0;
			border-radius: 8px;
			background: #f8fafc;
			padding: 12px;
			margin-bottom: 16px;
		}
		.rms-kds-report .report-summary .summary-value {
			font-variant-numeric: tabular-nums;
			letter-spacing: 0;
		}
		.rms-kds-report .rms-row-actions {
			display: flex;
			align-items: center;
			gap: 6px;
			min-height: 32px;
			white-space: nowrap;
		}
		.rms-kds-report .rms-row-secondary {
			display: flex;
			align-items: center;
			gap: 4px;
		}
		.rms-kds-report .rms-row-action.btn {
			height: 26px;
			border-radius: 999px;
			padding: 0 9px;
			font-size: 11px;
			font-weight: 650;
			line-height: 24px;
			box-shadow: none;
		}
		.rms-kds-report .rms-row-action--primary.btn {
			border-color: #0f766e;
			background: #0f766e;
			color: #fff;
		}
		.rms-kds-report .rms-row-action--quiet.btn {
			border-color: #e2e8f0;
			background: #f8fafc;
			color: #475569;
		}
		.rms-kds-report .rms-row-action--terminal.btn {
			border-color: #fecaca;
			background: #fff1f2;
			color: #be123c;
		}
		.rms-kds-report .rms-kds-status,
		.rms-kds-report .rms-age-pill,
		.rms-kds-report .rms-note-pill {
			display: inline-flex;
			align-items: center;
			gap: 6px;
			border-radius: 999px;
			padding: 3px 9px;
			font-size: 12px;
			font-weight: 650;
			line-height: 1.25;
			white-space: nowrap;
			border: 1px solid transparent;
		}
		.rms-kds-report .rms-kds-status::before {
			content: "";
			width: 6px;
			height: 6px;
			border-radius: 999px;
			background: currentColor;
		}
		.rms-kds-report .rms-kds-status--queued {
			background: #fffbeb;
			border-color: #fde68a;
			color: #92400e;
		}
		.rms-kds-report .rms-kds-status--preparing {
			background: #fff7ed;
			border-color: #fed7aa;
			color: #9a3412;
		}
		.rms-kds-report .rms-kds-status--ready {
			background: #ecfdf5;
			border-color: #a7f3d0;
			color: #047857;
		}
		.rms-kds-report .rms-kds-status--bumped {
			background: #f1f5f9;
			border-color: #e2e8f0;
			color: #64748b;
		}
		.rms-kds-report .rms-age-pill--fresh {
			background: #f8fafc;
			border-color: #e2e8f0;
			color: #475569;
		}
		.rms-kds-report .rms-age-pill--warn {
			background: #fffbeb;
			border-color: #fde68a;
			color: #92400e;
		}
		.rms-kds-report .rms-age-pill--late {
			background: #fff1f2;
			border-color: #fecdd3;
			color: #be123c;
		}
		.rms-kds-report .rms-age-pill--stale {
			background: #f1f5f9;
			border-color: #cbd5e1;
			color: #475569;
		}
		.rms-kds-report .rms-note-pill {
			max-width: 210px;
			overflow: hidden;
			text-overflow: ellipsis;
			background: #fff1f2;
			border-color: #fecdd3;
			color: #be123c;
		}
	</style>`).appendTo("head");
}

function actions_for(row) {
	const actions = [{ act: "open", label: __("Open"), cls: "btn-default" }];

	const advance = ADVANCE_LABELS[row.next_status];
	if (advance) {
		actions.push({ act: "advance", label: advance.label, cls: advance.cls });
	}

	// Clearing a ticket that is still cooking is legal and sometimes the only way out of
	// a jam — a dish 86'd mid-service, a table that walked. Kept separate from the
	// advance button so it is never the one hit by accident.
	if (cint(row.can_bump)) {
		actions.push({ act: "bump", label: __("Bump"), cls: "btn-default" });
	}

	if (cint(row.can_recall)) {
		actions.push({ act: "recall", label: __("Recall"), cls: "btn-default" });
	}

	actions.push({ act: "chit", label: __("Chit"), cls: "btn-default" });

	return actions;
}

function action_button(a, ticket, next, extra_class) {
	return `<button type="button" class="btn btn-xs rms-row-action ${extra_class}"
		data-act="${a.act}" data-ticket="${frappe.utils.escape_html(ticket)}"
		data-next="${frappe.utils.escape_html(next || "")}"
	>${frappe.utils.escape_html(a.label)}</button>`;
}

function format_age(minutes) {
	const total = cint(minutes);
	if (total >= 60) {
		const hours = Math.floor(total / 60);
		const mins = total % 60;
		return mins ? `${hours}h ${mins}m` : `${hours}h`;
	}
	return `${total}m`;
}

frappe.query_reports["RMS Kitchen Display"] = {
	filters: [
		{
			fieldname: "outlet",
			label: __("Outlet"),
			fieldtype: "Link",
			options: "RMS Restaurant Outlet",
			reqd: 1,
			//: `outlet` is mandatory, so without a default the report opens dead — see
			//: rms/public/js/rms_report_filters.bundle.js.
			default: window.rms?.reports?.default_outlet(),
		},
		{
			fieldname: "station",
			label: __("Station"),
			fieldtype: "Link",
			options: "RMS KDS Station",
			// Stations are per-outlet and their names repeat across outlets ("Kitchen" in
			// every one), so an unfiltered picker offers the same six labels twice.
			get_query() {
				const outlet = frappe.query_report.get_filter_value("outlet");
				return { filters: outlet ? { outlet } : {} };
			},
		},
		{
			fieldname: "status",
			label: __("Status"),
			fieldtype: "Select",
			options: ["", "Queued", "Preparing", "Ready", "Bumped"].join("\n"),
		},
		{
			fieldname: "course",
			label: __("Course"),
			fieldtype: "Select",
			options: ["", "Appetizer", "Main Course", "Dessert", "Beverage", "Held"].join("\n"),
		},
		{
			fieldname: "order_type",
			label: __("Order Type"),
			fieldtype: "Select",
			options: ["", "Dine-In", "Takeaway", "Counter", "Delivery"].join("\n"),
		},
		{
			fieldname: "include_bumped",
			label: __("Include Bumped"),
			fieldtype: "Check",
			default: 0,
		},
		// No default dates: a ticket fired before midnight and never bumped is exactly
		// what someone opens this report to find, and a default range would hide it. The
		// server asks for a range only when bumped tickets are included.
		{ fieldname: "from_date", label: __("From Date"), fieldtype: "Date" },
		{ fieldname: "to_date", label: __("To Date"), fieldtype: "Date" },
	],

	formatter(value, row, column, data, default_formatter) {
		if (column.fieldname === "actions") {
			const actions = actions_for(data);
			const primary =
				actions.find((a) => a.act === "advance") ||
				actions.find((a) => a.act === "recall");
			const secondary = actions.filter((a) => a !== primary);

			return `<div class="rms-row-actions">
				${
					primary
						? action_button(
								primary,
								data.name,
								data.next_status,
								primary.act === "advance" && data.next_status === "Bumped"
									? "rms-row-action--terminal"
									: "rms-row-action--primary"
						  )
						: ""
				}
				<div class="rms-row-secondary">
					${secondary
						.map((a) =>
							action_button(
								a,
								data.name,
								data.next_status,
								a.act === "bump"
									? "rms-row-action--terminal"
									: "rms-row-action--quiet"
							)
						)
						.join("")}
				</div>
			</div>`;
		}

		if (column.fieldname === "status") {
			const status_class = String(data.status || "").toLowerCase();
			return `<span class="rms-kds-status rms-kds-status--${frappe.utils.escape_html(
				status_class
			)}">${frappe.utils.escape_html(__(data.status || ""))}</span>`;
		}

		// Item names and guest notes are free text that reaches the datatable's innerHTML
		// unescaped — Frappe's Data formatter passes its value straight through.
		if (column.fieldname === "item_summary") {
			return frappe.utils.escape_html(value || "");
		}
		if (column.fieldname === "notes") {
			const safe = frappe.utils.escape_html(value || "");
			return safe ? `<span class="rms-note-pill" title="${safe}">${safe}</span>` : "";
		}

		const formatted = default_formatter(value, row, column, data);

		// Every station is named `<outlet> - <station>`, and the outlet is a mandatory
		// filter, so the docname truncates to "_RMS Test Bistro - …" in every row and the
		// one word that matters — Kitchen, Bar, Grill — is the part that gets cut. Show
		// the short name over the link the docname built, rather than rebuilding the
		// anchor here and having to guess the desk route.
		if (column.fieldname === "station" && data.station_name) {
			const $link = $(formatted);
			// A Link with a value always formats to a single anchor; anything else (an
			// empty cell, a future Frappe change) is left exactly as it came.
			if ($link.length === 1) return $link.text(data.station_name).prop("outerHTML");
		}

		// Age is the column you scan when a pass is backing up, so it carries the warning
		// rather than the row: a tinted row fights the status colours beside it. Same two
		// thresholds as the KDS card, so a ticket that is amber on the wall is amber here.
		if (column.fieldname === "age_minutes") {
			const cls = cint(data.is_stale)
				? "stale"
				: cint(data.is_late)
				? "late"
				: cint(data.is_warn)
				? "warn"
				: "fresh";
			return `<span class="rms-age-pill rms-age-pill--${cls}">${format_age(value)}</span>`;
		}

		return formatted;
	},

	// Buttons do not fit the 33px default; the row clips them to a sliver.
	get_datatable_options(options) {
		return Object.assign(options, { cellHeight: 46 });
	},

	onload(report) {
		install_report_styles(report);
		window.rms?.reports?.ensure_outlet(report);

		//: A ticket moved from here has to disappear from the queue, or the next click
		//: lands on a row whose buttons no longer match its status.
		const move = (ticket, status, message) =>
			frappe
				.call({
					method: "rms.api.kds.update_item_status",
					args: { ticket, status },
					freeze: true,
					freeze_message: __("Updating…"),
				})
				.then(() => {
					frappe.show_alert({ message, indicator: "green" });
					report.refresh();
				});

		report.page.wrapper.on("click", ".rms-row-action", (e) => {
			e.preventDefault();
			e.stopPropagation();

			const $btn = $(e.currentTarget);
			const ticket = String($btn.data("ticket"));

			switch (String($btn.data("act"))) {
				case "open":
					frappe.set_route("Form", "RMS KDS Ticket", ticket);
					break;

				case "advance": {
					const next = String($btn.data("next"));
					move(ticket, next, __("Ticket {0} is {1}", [ticket, __(next)]));
					break;
				}

				case "bump":
					// Confirmed, unlike the advance: bumping is terminal. `ALLOWED_TRANSITIONS`
					// gives a bumped ticket nowhere to go, so a mis-click cannot be undone
					// from any screen — the line has to be re-fired from the order.
					frappe.confirm(
						__(
							"Bump ticket {0}? It leaves the kitchen screen and cannot be moved back.",
							[ticket]
						),
						() => move(ticket, "Bumped", __("Ticket {0} bumped", [ticket]))
					);
					break;

				case "recall":
					move(ticket, "Preparing", __("Ticket {0} recalled to the stove", [ticket]));
					break;

				case "chit":
					frappe
						.call({
							method: "rms.api.printing.print_kitchen_ticket",
							args: { ticket },
							freeze: true,
							freeze_message: __("Printing…"),
						})
						.then((r) => {
							if (r.message && r.message.printed) {
								frappe.show_alert({
									message: __("Sent to the station printer"),
									indicator: "green",
								});
								return;
							}
							// No station printer, or it is unreachable. There is no PDF
							// fallback here the way there is for a receipt: a chit is a
							// kitchen-side document and nobody hands one to a guest, so
							// saying why is more use than opening a download.
							frappe.msgprint({
								title: __("Not Printed"),
								indicator: "orange",
								message:
									r.message && r.message.reason === "no_printer"
										? __("This station has no active kitchen printer.")
										: __(
												"The station printer could not be reached. See the Error Log."
										  ),
							});
						});
					break;
			}
		});
	},
};
