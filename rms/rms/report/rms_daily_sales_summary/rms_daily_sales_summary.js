// Copyright (c) 2026, rabiul737@gmail.com and contributors
// For license information, please see license.txt

frappe.query_reports["RMS Daily Sales Summary"] = {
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
			fieldname: "order_type",
			label: __("Order Type"),
			fieldtype: "Select",
			options: ["", "Dine-In", "Takeaway", "Counter", "Delivery"],
		},
		{
			fieldname: "shift_session",
			label: __("Shift Session"),
			fieldtype: "Link",
			options: "RMS POS Shift Session",
		},
	],
};
