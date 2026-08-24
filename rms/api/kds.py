# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Kitchen Display System endpoints (SRS.md §4.1)."""

import frappe
from frappe import _
from frappe.utils import now_datetime, time_diff_in_seconds

#: Statuses a ticket can be in while it still belongs on a kitchen screen.
LIVE_STATUSES = ("Queued", "Preparing", "Ready")

#: Legal forward transitions. A bumped ticket is done and cannot move again.
ALLOWED_TRANSITIONS = {
	"Queued": ("Preparing", "Ready", "Bumped"),
	"Preparing": ("Ready", "Bumped"),
	"Ready": ("Bumped", "Preparing"),
	"Bumped": (),
}


@frappe.whitelist()
def get_active_tickets(outlet: str, station: str | None = None, include_bumped: bool = False):
	"""Live tickets for a kitchen screen, oldest first, with elapsed seconds."""
	if not frappe.has_permission("RMS KDS Ticket"):
		raise frappe.PermissionError

	filters = {"outlet": outlet}
	if station:
		filters["station"] = station
	if not frappe.parse_json(include_bumped or "false"):
		filters["status"] = ("in", LIVE_STATUSES)

	tickets = frappe.get_all(
		"RMS KDS Ticket",
		filters=filters,
		fields=[
			"name",
			"order",
			"station",
			"dining_table as table",
			"order_type",
			"course",
			"status",
			"fired_at",
			"started_at",
			"ready_at",
		],
		order_by="fired_at asc",
	)

	if not tickets:
		return []

	rows = frappe.get_all(
		"RMS KDS Ticket Item",
		filters={"parent": ("in", [t.name for t in tickets])},
		fields=[
			"parent",
			"name",
			"item_code",
			"item_name",
			"qty",
			"course",
			"status",
			"special_instructions",
			"modifier_summary",
		],
		order_by="idx asc",
	)

	by_ticket = {}
	for row in rows:
		by_ticket.setdefault(row.parent, []).append(row)

	now = now_datetime()
	for ticket in tickets:
		ticket["items"] = by_ticket.get(ticket.name, [])
		ticket["elapsed_seconds"] = int(time_diff_in_seconds(now, ticket.fired_at)) if ticket.fired_at else 0

	return tickets


@frappe.whitelist()
def update_item_status(ticket: str, status: str, item_row: str | None = None):
	"""Advance a whole ticket, or a single line within it.

	Advancing the last outstanding line rolls the ticket forward automatically, which
	is how a cook clears a ticket without a separate bump action.
	"""
	doc = frappe.get_doc("RMS KDS Ticket", ticket)

	if not frappe.has_permission("RMS KDS Ticket", "write", doc=doc):
		raise frappe.PermissionError

	if item_row:
		row = next((i for i in doc.items if i.name == item_row), None)
		if not row:
			frappe.throw(_("Row {0} is not on ticket {1}.").format(item_row, ticket))

		row.status = status
		doc.save()

		if all(i.status in ("Ready", "Served") for i in doc.items):
			_transition(doc, "Ready" if status == "Ready" else status)

		return _ticket_result(doc)

	_transition(doc, status)
	return _ticket_result(doc)


def _transition(doc, status):
	if status == doc.status:
		return

	if status not in ALLOWED_TRANSITIONS.get(doc.status, ()):
		frappe.throw(_("Cannot move ticket {0} from {1} to {2}.").format(doc.name, doc.status, status))

	doc.status = status
	for row in doc.items:
		if status == "Bumped":
			row.status = "Served"
		elif status in ("Preparing", "Ready"):
			row.status = status

	doc.save()


def _ticket_result(doc):
	return {
		"status": "success",
		"ticket": doc.name,
		"ticket_status": doc.status,
		"items": [{"name": i.name, "status": i.status} for i in doc.items],
	}


@frappe.whitelist()
def bump_ticket(ticket: str):
	"""Clear a finished ticket off the screen."""
	return update_item_status(ticket, "Bumped")


@frappe.whitelist()
def get_station_summary(outlet: str):
	"""Per-station live ticket counts, for the KDS station picker."""
	if not frappe.has_permission("RMS KDS Ticket"):
		raise frappe.PermissionError

	rows = frappe.db.sql(
		"""
		SELECT station, status, COUNT(name) AS ticket_count
		FROM `tabRMS KDS Ticket`
		WHERE outlet = %(outlet)s AND status IN %(statuses)s
		GROUP BY station, status
		""",
		{"outlet": outlet, "statuses": LIVE_STATUSES},
		as_dict=True,
	)

	summary = {}
	for row in rows:
		summary.setdefault(row.station, {"Queued": 0, "Preparing": 0, "Ready": 0})
		summary[row.station][row.status] = row.ticket_count

	return summary
