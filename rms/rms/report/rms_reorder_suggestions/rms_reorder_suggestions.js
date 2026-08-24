// Copyright (c) 2026, rabiul737@gmail.com and contributors
// For license information, please see license.txt

frappe.query_reports["RMS Reorder Suggestions"] = {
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
		},
		{
			fieldname: "cover_days",
			label: __("Days of Cover"),
			fieldtype: "Int",
			default: 7,
		},
		{
			fieldname: "history_days",
			label: __("Usage History (days)"),
			fieldtype: "Int",
			default: 14,
		},
		{
			fieldname: "only_below_cover",
			label: __("Only Below Cover"),
			fieldtype: "Check",
			default: 1,
		},
	],

	onload(report) {
		window.rms?.reports?.ensure_outlet(report);

		report.page.add_inner_button(__("Create Material Request"), async () => {
			const outlet = frappe.query_report.get_filter_value("outlet");
			if (!outlet) {
				frappe.msgprint(__("Select an outlet first."));
				return;
			}

			// Send the rows on screen so what the buyer reviewed is what gets ordered.
			const rows = (frappe.query_report.data || [])
				.filter((r) => r.urgency !== "OK" && r.suggested_qty > 0)
				.map((r) => ({ item_code: r.item_code, suggested_qty: r.suggested_qty }));

			if (!rows.length) {
				frappe.msgprint(__("Nothing is below its cover target."));
				return;
			}

			const r = await frappe.call({
				method: "rms.api.procurement.create_material_request",
				args: { outlet, items: JSON.stringify(rows) },
				freeze: true,
				freeze_message: __("Creating draft request…"),
			});

			frappe.msgprint({
				title: __("Draft Created"),
				indicator: "green",
				message: __("Material Request {0} with {1} items. Review and submit it.", [
					`<a href="/app/material-request/${r.message.material_request}">${r.message.material_request}</a>`,
					r.message.item_count,
				]),
			});
		});
	},

	formatter(value, row, column, data, default_formatter) {
		value = default_formatter(value, row, column, data);

		if (!data) return value;

		if (column.fieldname === "urgency") {
			const colours = { Critical: "var(--red-500)", Low: "var(--orange-500)" };
			const colour = colours[data.urgency];
			if (colour) {
				value = `<span style="color:${colour};font-weight:600">${value}</span>`;
			}
		}

		if (column.fieldname === "days_of_cover" && data.days_of_cover <= 2) {
			value = `<span style="color: var(--red-500); font-weight: 600">${value}</span>`;
		}

		return value;
	},
};
