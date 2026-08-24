// Copyright (c) 2026, rabiul737@gmail.com and contributors
// For license information, please see license.txt

frappe.query_reports["RMS Menu Engineering"] = {
	//: `outlet` is mandatory, so without a default the report opens dead — see
	//: rms/public/js/rms_report_filters.bundle.js.
	onload: (report) => window.rms?.reports?.ensure_outlet(report),
	filters: [
		{
			fieldname: "outlet",
			label: __("Outlet"),
			fieldtype: "Link",
			options: "RMS Restaurant Outlet",
			reqd: 1,
			default: window.rms?.reports?.default_outlet(),
			get_data: () => [],
		},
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
			fieldname: "item_group",
			label: __("Item Group"),
			fieldtype: "Link",
			options: "Item Group",
		},
	],
	formatter(value, row, column, data, default_formatter) {
		value = default_formatter(value, row, column, data);

		if (column.fieldname === "classification" && data) {
			const colours = {
				Star: "green",
				Plowhorse: "orange",
				Puzzle: "blue",
				Dog: "red",
			};
			const colour = colours[data.classification];
			if (colour) {
				value = `<span style="color: var(--text-on-${colour}, inherit); font-weight: 600">${value}</span>`;
			}
		}

		if (
			column.fieldname === "food_cost_percentage" &&
			data &&
			data.food_cost_percentage > 40
		) {
			value = `<span style="color: var(--red-500)">${value}</span>`;
		}

		return value;
	},
};
