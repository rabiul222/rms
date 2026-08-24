# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Dev-site housekeeping.

Running the suite against a real site (rather than CI's throwaway `test_site`) leaves
committed orders, tickets and shifts behind, because several API calls commit by
design. These helpers put the operational screens back into a clean state without
touching accounting records.

	bench --site <site> execute rms.setup.demo.reset_transactions --kwargs "{'outlet': '...'}"
"""

import frappe

LIVE_TICKET_STATUSES = ("Queued", "Preparing", "Ready")


def reset_transactions(outlet):
	"""Clear the KDS board, close stray shifts and free every table for one outlet.

	Deliberately does **not** delete RMS Orders or Sales Invoices — those are
	accounting records, and removing them is never the safe default.
	"""
	tickets = frappe.get_all(
		"RMS KDS Ticket",
		filters={"outlet": outlet, "status": ("in", LIVE_TICKET_STATUSES)},
		pluck="name",
	)
	for name in tickets:
		frappe.db.set_value("RMS KDS Ticket", name, "status", "Bumped", update_modified=False)

	shifts = frappe.get_all(
		"RMS POS Shift Session",
		filters={"outlet": outlet, "status": "Open"},
		pluck="name",
	)
	for name in shifts:
		frappe.db.set_value("RMS POS Shift Session", name, "status", "Closed", update_modified=False)

	tables = frappe.get_all("RMS Dining Table", filters={"outlet": outlet}, pluck="name")
	for name in tables:
		frappe.db.set_value(
			"RMS Dining Table",
			name,
			{
				"status": "Available",
				"current_active_order": None,
				"occupied_since": None,
				"current_server": None,
			},
			update_modified=False,
		)

	frappe.db.commit()  # nosemgrep - seeder/maintenance script, not a request cycle

	summary = {
		"tickets_bumped": len(tickets),
		"shifts_closed": len(shifts),
		"tables_reset": len(tables),
	}
	print(f"reset_transactions({outlet}): {summary}")
	return summary


def reset_all_outlets():
	for outlet in frappe.get_all("RMS Restaurant Outlet", pluck="name"):
		reset_transactions(outlet)
