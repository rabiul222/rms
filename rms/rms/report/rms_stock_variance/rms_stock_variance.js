// Copyright (c) 2026, rabiul737@gmail.com and contributors
// For license information, please see license.txt

frappe.query_reports["RMS Stock Variance"] = {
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
	],
	formatter(value, row, column, data, default_formatter) {
		value = default_formatter(value, row, column, data);

		// BG-03 targets variance under 1.5%; flag anything past it.
		if (column.fieldname === "variance_percentage" && data) {
			if (Math.abs(data.variance_percentage) > 1.5) {
				value = `<span style="color: var(--red-500); font-weight: 600">${value}</span>`;
			}
		}

		return value;
	},
};
