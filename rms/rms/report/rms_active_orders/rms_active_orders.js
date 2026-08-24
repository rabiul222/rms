// Copyright (c) 2026, rabiul737@gmail.com and contributors
// For license information, please see license.txt

/* Active orders as a work queue, with each row's actions on the row.
 *
 * The buttons are rendered by `formatter` into the Actions cell and handled by one
 * delegated listener on the page wrapper — a datatable re-renders its cells on every
 * sort, filter and refresh, so anything bound to a button directly is lost the first
 * time the user sorts a column.
 *
 * None of them do the work here. Pay and Split hand the order to the till through
 * `frappe.route_options`, which is where the shift, the drawer and the tender keypad
 * live; Cancel goes through Frappe's own cancel so the RMS Order controller still runs
 * `on_cancel` and releases the table. This report stays read-only.
 */

(() => {
	const REPORT_STYLE_ID = "rms-active-orders-report-style";

	function install_report_styles(report) {
		report.page.wrapper.addClass("rms-active-orders-report");
		if (document.getElementById(REPORT_STYLE_ID)) return;

		$(`<style id="${REPORT_STYLE_ID}">
		.rms-active-orders-report .report-summary {
			display: grid;
			grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
			gap: 0;
			border: 1px solid #e2e8f0;
			border-radius: 8px;
			background: #f8fafc;
			padding: 12px;
			margin-bottom: 16px;
		}
		.rms-active-orders-report .report-summary .summary-item {
			width: auto;
			min-width: 0;
			padding: 8px 12px;
			text-align: center;
		}
		.rms-active-orders-report .report-summary .summary-label {
			display: block;
			height: auto !important;
			min-height: 20px;
			overflow: visible !important;
			text-overflow: clip;
			white-space: normal;
			line-height: 20px;
			padding-bottom: 2px;
		}
		.rms-active-orders-report .report-summary .summary-value {
			height: 32px !important;
			min-height: 32px;
			overflow: visible !important;
			font-variant-numeric: tabular-nums;
			letter-spacing: 0;
			line-height: 32px;
			padding: 0 !important;
		}
		.rms-active-orders-report .dt-header {
			height: 81px !important;
		}
		.rms-active-orders-report .dt-row-filter,
		.rms-active-orders-report .dt-row-filter .dt-cell--filter {
			height: 46px !important;
		}
		.rms-active-orders-report .dt-row-filter .dt-filter.dt-input {
			height: 28px;
			min-height: 28px;
			margin-top: 8px;
			margin-bottom: 8px;
			border: 1px solid #e2e8f0;
			border-radius: 8px;
			background: #f8fafc;
			box-shadow: none;
			line-height: 26px;
		}
		.rms-active-orders-report .rms-row-actions {
			display: flex;
			align-items: center;
			gap: 6px;
			min-height: 32px;
			white-space: nowrap;
		}
		.rms-active-orders-report .rms-row-secondary {
			display: flex;
			align-items: center;
			gap: 4px;
		}
		.rms-active-orders-report .rms-row-action.btn {
			height: 26px;
			border-radius: 999px;
			padding: 0 9px;
			font-size: 11px;
			font-weight: 650;
			line-height: 24px;
			box-shadow: none;
		}
		.rms-active-orders-report .rms-row-action--primary.btn {
			border-color: #0f766e;
			background: #0f766e;
			color: #fff;
		}
		.rms-active-orders-report .rms-row-action--quiet.btn {
			border-color: #e2e8f0;
			background: #f8fafc;
			color: #475569;
		}
		.rms-active-orders-report .rms-row-action--terminal.btn {
			border-color: #fecaca;
			background: #fff1f2;
			color: #be123c;
		}
		.rms-active-orders-report .rms-order-status,
		.rms-active-orders-report .rms-age-pill,
		.rms-active-orders-report .rms-money-pill,
		.rms-active-orders-report .rms-meta-pill {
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
		.rms-active-orders-report .rms-order-status::before {
			content: "";
			width: 6px;
			height: 6px;
			border-radius: 999px;
			background: currentColor;
		}
		.rms-active-orders-report .rms-order-status--draft {
			background: #f5f3ff;
			border-color: #ddd6fe;
			color: #6d28d9;
		}
		.rms-active-orders-report .rms-order-status--in-progress {
			background: #fffbeb;
			border-color: #fde68a;
			color: #92400e;
		}
		.rms-active-orders-report .rms-order-status--ready {
			background: #ecfdf5;
			border-color: #a7f3d0;
			color: #047857;
		}
		.rms-active-orders-report .rms-order-status--served,
		.rms-active-orders-report .rms-order-status--billed {
			background: #eff6ff;
			border-color: #bfdbfe;
			color: #1d4ed8;
		}
		.rms-active-orders-report .rms-order-status--paid {
			background: #f0fdf4;
			border-color: #bbf7d0;
			color: #15803d;
		}
		.rms-active-orders-report .rms-order-status--cancelled {
			background: #fff1f2;
			border-color: #fecdd3;
			color: #be123c;
		}
		.rms-active-orders-report .rms-age-pill--fresh {
			background: #f8fafc;
			border-color: #e2e8f0;
			color: #475569;
		}
		.rms-active-orders-report .rms-age-pill--late {
			background: #fff1f2;
			border-color: #fecdd3;
			color: #be123c;
		}
		.rms-active-orders-report .rms-age-pill--stale {
			background: #f1f5f9;
			border-color: #cbd5e1;
			color: #475569;
		}
		.rms-active-orders-report .rms-money-pill--due {
			background: #fffbeb;
			border-color: #fde68a;
			color: #92400e;
		}
		.rms-active-orders-report .rms-money-pill--paid {
			background: #ecfdf5;
			border-color: #a7f3d0;
			color: #047857;
		}
		.rms-active-orders-report .rms-money-pill--open {
			background: #f8fafc;
			border-color: #e2e8f0;
			color: #475569;
		}
		.rms-active-orders-report .rms-meta-pill {
			background: #f8fafc;
			border-color: #e2e8f0;
			color: #334155;
		}
		.rms-active-orders-report .rms-guest-name {
			display: inline-block;
			max-width: 140px;
			overflow: hidden;
			text-overflow: ellipsis;
			vertical-align: middle;
			white-space: nowrap;
		}
	</style>`).appendTo("head");
	}

	//: Which buttons a row gets. `can_settle` is computed server-side against the same rules
	//: the API guards itself with, rather than being re-derived from status here.
	function actions_for(row) {
		const actions = [{ act: "open", label: __("Open") }];

		if (cint(row.can_settle)) {
			actions.push({ act: "pay", label: __("Pay") });
			actions.push({ act: "add", label: __("Add") });
			actions.push({ act: "split", label: __("Split") });
			actions.push({ act: "cancel", label: __("Cancel") });
		}

		if (row.sales_invoice) {
			actions.push({ act: "receipt", label: __("Receipt") });
		}

		return actions;
	}

	function action_button(a, order, extra_class) {
		return `<button type="button" class="btn btn-xs rms-row-action ${extra_class}"
		data-act="${a.act}" data-order="${frappe.utils.escape_html(order)}"
	>${frappe.utils.escape_html(a.label)}</button>`;
	}

	function format_age(minutes) {
		const total = Math.max(cint(minutes), 0);
		if (total >= 1440) {
			const days = Math.floor(total / 1440);
			const hours = Math.floor((total % 1440) / 60);
			return hours ? `${days}d ${hours}h` : `${days}d`;
		}
		if (total >= 60) {
			const hours = Math.floor(total / 60);
			const mins = total % 60;
			return mins ? `${hours}h ${mins}m` : `${hours}h`;
		}
		return `${total}m`;
	}

	function status_class(status) {
		return String(status || "")
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/(^-|-$)/g, "");
	}

	frappe.query_reports["RMS Active Orders"] = {
		filters: [
			{
				fieldname: "outlet",
				label: __("Outlet"),
				fieldtype: "Link",
				options: "RMS Restaurant Outlet",
				reqd: 1,
				//: `outlet` is mandatory, so without a default the report opens dead — see
				//: rms/public/js/rms_report_filters.bundle.js. `ensure_outlet` in `onload`
				//: below is the fallback; there must not be a second `onload` key here, or
				//: the object literal drops one of them silently.
				default: window.rms?.reports?.default_outlet(),
				get_data: () => [],
			},
			{
				fieldname: "status",
				label: __("Status"),
				fieldtype: "Select",
				options: ["", "Draft", "In Progress", "Ready", "Served", "Billed", "Paid"].join(
					"\n"
				),
			},
			{
				fieldname: "order_type",
				label: __("Order Type"),
				fieldtype: "Select",
				options: ["", "Dine-In", "Takeaway", "Counter", "Delivery"].join("\n"),
			},
			{
				fieldname: "server",
				label: __("Server"),
				fieldtype: "Link",
				options: "User",
			},
			{
				fieldname: "include_settled",
				label: __("Include Settled"),
				fieldtype: "Check",
				default: 0,
			},
			// No default dates: an unpaid order from three days ago is exactly what someone
			// opens this report to find, and a default range would hide it. The server asks
			// for a range only when settled orders are included.
			{ fieldname: "from_date", label: __("From Date"), fieldtype: "Date" },
			{ fieldname: "to_date", label: __("To Date"), fieldtype: "Date" },
		],

		formatter(value, row, column, data, default_formatter) {
			if (column.fieldname === "actions") {
				const actions = actions_for(data);
				const primary =
					actions.find((a) => a.act === "pay") ||
					actions.find((a) => a.act === "receipt") ||
					actions.find((a) => a.act === "open");
				const secondary = actions.filter((a) => a !== primary);

				return `<div class="rms-row-actions">
				${primary ? action_button(primary, data.name, "rms-row-action--primary") : ""}
				<div class="rms-row-secondary">
					${secondary
						.map((a) =>
							action_button(
								a,
								data.name,
								a.act === "cancel"
									? "rms-row-action--terminal"
									: "rms-row-action--quiet"
							)
						)
						.join("")}
				</div>
			</div>`;
			}

			const formatted = default_formatter(value, row, column, data);

			// Age is the column you scan when hunting a forgotten bill, so it carries the
			// warning rather than the row: a tinted row fights the status colours beside it.
			if (column.fieldname === "age_minutes") {
				const cls = cint(data.is_stale) ? "stale" : cint(data.is_late) ? "late" : "fresh";
				return `<span class="rms-age-pill rms-age-pill--${cls}" title="${frappe.utils.escape_html(
					formatted
				)} ${__("minutes")}">${format_age(value)}</span>`;
			}

			if (column.fieldname === "status") {
				const cls = status_class(data.status);
				return `<span class="rms-order-status rms-order-status--${frappe.utils.escape_html(
					cls
				)}">${frappe.utils.escape_html(__(data.status || ""))}</span>`;
			}

			if (column.fieldname === "outstanding_amount") {
				const due = Number(data.outstanding_amount || 0);
				const cls = due > 0 ? "due" : data.sales_invoice ? "paid" : "open";
				return `<span class="rms-money-pill rms-money-pill--${cls}">${formatted}</span>`;
			}

			if (column.fieldname === "order_type" || column.fieldname === "order_source") {
				const safe = frappe.utils.escape_html(value || "");
				return safe ? `<span class="rms-meta-pill">${safe}</span>` : "";
			}

			if (column.fieldname === "customer_name") {
				const safe = frappe.utils.escape_html(value || "");
				return safe ? `<span class="rms-guest-name" title="${safe}">${safe}</span>` : "";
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

			// Cleared first so returning to the report does not stack a second listener.
			report.page.wrapper.off("click.rmsrow").on("click.rmsrow", ".rms-row-action", (e) => {
				e.preventDefault();
				e.stopPropagation();

				const $btn = $(e.currentTarget);
				const order = String($btn.data("order"));

				switch (String($btn.data("act"))) {
					case "open":
						frappe.set_route("Form", "RMS Order", order);
						break;

					case "pay":
						frappe.route_options = { settle_order: order };
						frappe.set_route("rms-pos");
						break;

					case "add":
						frappe.route_options = { add_to_order: order };
						frappe.set_route("rms-pos");
						break;

					case "split":
						frappe.route_options = { split_order: order };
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

					case "cancel":
						// Straight through Frappe so `RMSOrder.on_cancel` still runs — it drops
						// the kitchen tickets and frees the table. Confirmed because a cancelled
						// order cannot be un-cancelled, only amended.
						frappe.confirm(
							__(
								"Cancel order {0}? This releases its table and drops its kitchen tickets.",
								[order]
							),
							() =>
								frappe
									.call({
										method: "frappe.client.cancel",
										args: { doctype: "RMS Order", name: order },
										freeze: true,
										freeze_message: __("Cancelling…"),
									})
									.then(() => {
										frappe.show_alert({
											message: __("Order {0} cancelled", [order]),
											indicator: "orange",
										});
										frappe.query_report.refresh();
									})
						);
						break;
				}
			});
		},
	};
})();
