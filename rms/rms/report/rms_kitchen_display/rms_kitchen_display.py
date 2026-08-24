# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Kitchen tickets, with the actions for each one on the row itself.

The `rms-kds` board is the screen for this during service: cards on a wall, colour-coded
by how long they have been up, refreshing themselves. It is deliberately not a work queue
— you cannot sort it, filter it to one course, or see what happened to a ticket after it
was bumped.

This is the same tickets as a report, for the times you need to *work through* them rather
than watch them: a pass that is backing up, a station nobody is standing at, an order the
floor swears was never sent, a review of last night's ticket times. Every row carries its
own Start / Ready / Bump / Recall / Chit buttons, so the list is also the thing you act on
— see the `formatter` in the .js.

The buttons go through `rms.api.kds`, the same endpoints the board itself calls, so the
transition guard and the permission check stay in one place. This report never writes to a
ticket directly.

Sibling of [rms_active_orders](../rms_active_orders/rms_active_orders.py), which does the
same job for the bill; the two are the front and back of the same service.
"""

import frappe
from frappe import _
from frappe.utils import cint, flt, now_datetime

from rms.api.kds import ALLOWED_TRANSITIONS, LIVE_STATUSES

#: The single forward advance offered per status, matching the `NEXT` map the KDS card
#: draws (rms/public/js/rms_kds.bundle.jsx). A cook on the board gets one button; a manager
#: here gets the same one, plus Bump as an escape hatch and Recall to pull a plate back.
NEXT_STATUS = {"Queued": "Preparing", "Preparing": "Ready", "Ready": "Bumped"}

#: Minutes on the pass before a ticket is worth looking at, and before it is a problem.
#: Same thresholds as the KDS card colours (WARN_AFTER / LATE_AFTER over there, in
#: seconds) — a ticket that is amber on the wall must not read as fine here.
WARN_MINUTES = 5
LATE_MINUTES = 10
STALE_MINUTES = 60

#: Lines that are done. Anything else on a ticket is still owed to the guest.
DONE_ITEM_STATUSES = ("Ready", "Served")


def execute(filters=None):
	filters = frappe._dict(filters or {})
	_validate(filters)

	rows = _get_tickets(filters)
	return _columns(), rows, None, None, _summary(rows)


def _validate(filters):
	if not filters.get("outlet"):
		frappe.throw(_("Select an outlet."))

	if not frappe.has_permission("RMS Restaurant Outlet", doc=filters.outlet):
		raise frappe.PermissionError

	if not frappe.has_permission("RMS KDS Ticket"):
		raise frappe.PermissionError

	# Live tickets are few, so they need no date bound. Bumped ones are every plate the
	# kitchen has ever sent, and pulling a fortnight of them into a datatable by accident
	# is a slow page and a confusing one. Same rule as `include_settled` on Active Orders.
	if cint(filters.get("include_bumped")) and not (filters.get("from_date") or filters.get("to_date")):
		frappe.throw(_("Set a date range when including bumped tickets."))


def _get_tickets(filters):
	conditions = {"outlet": filters.outlet}

	if filters.get("status"):
		conditions["status"] = filters.status
	elif not cint(filters.get("include_bumped")):
		conditions["status"] = ("in", LIVE_STATUSES)

	if filters.get("station"):
		conditions["station"] = filters.station

	if filters.get("course"):
		conditions["course"] = filters.course

	if filters.get("order_type"):
		conditions["order_type"] = filters.order_type

	# One key per fieldname, so the two bounds have to be combined rather than assigned
	# twice — a second `conditions["fired_at"] = ...` silently discards the first.
	start = f"{filters.get('from_date')} 00:00:00"
	end = f"{filters.get('to_date')} 23:59:59"
	if filters.get("from_date") and filters.get("to_date"):
		conditions["fired_at"] = ("between", [start, end])
	elif filters.get("from_date"):
		conditions["fired_at"] = (">=", start)
	elif filters.get("to_date"):
		conditions["fired_at"] = ("<=", end)

	tickets = frappe.get_all(
		"RMS KDS Ticket",
		filters=conditions,
		fields=[
			"name",
			"status",
			"station",
			"order",
			"order_type",
			"dining_table",
			"course",
			"fired_at",
			"started_at",
			"ready_at",
			"bumped_at",
		],
		# Oldest first, like the board: the ticket that has waited longest is the one
		# somebody has to deal with, and it belongs at the top of a queue.
		order_by="fired_at asc",
		limit_page_length=0,
	)

	if not tickets:
		return []

	items = _items_by_ticket([t.name for t in tickets])
	tables = {
		t.name: t.table_number
		for t in frappe.get_all(
			"RMS Dining Table", filters={"outlet": filters.outlet}, fields=["name", "table_number"]
		)
	}
	# A station is named `<outlet> - <station>`, and the outlet is a mandatory filter here,
	# so the docname spends its whole column width repeating what the filter bar already
	# says and truncates the one word that matters. The .js renders this instead, over the
	# link the docname still builds.
	stations = {
		s.name: s.station_name
		for s in frappe.get_all(
			"RMS KDS Station", filters={"outlet": filters.outlet}, fields=["name", "station_name"]
		)
	}

	now = now_datetime()
	for ticket in tickets:
		lines = items.get(ticket.name, [])

		ticket["table_number"] = tables.get(ticket.dining_table) or ""
		ticket["station_name"] = stations.get(ticket.station) or ticket.station
		# The separator is U+00D7, matching what the KDS card prints after each quantity —
		# a manager comparing the board to this list should not have to translate between
		# two notations. `noqa` because ruff reads it as a mistyped ASCII letter.
		ticket["item_summary"] = " · ".join(
			f"{flt(row.qty):g} × {row.item_name or row.item_code}"  # noqa: RUF001
			for row in lines
		)
		# Allergies and "no onions" live here. A manager chasing a complaint needs them on
		# the row — opening thirteen tickets to find the one with a note is the reason this
		# report exists at all.
		ticket["notes"] = " · ".join(
			note for row in lines for note in (row.modifier_summary, row.special_instructions) if note
		)
		ticket["item_count"] = len(lines)
		ticket["total_qty"] = sum(flt(row.qty) for row in lines)
		ticket["pending_items"] = sum(1 for row in lines if row.status not in DONE_ITEM_STATUSES)

		# Computed here, not in the browser: a kitchen terminal with a wrong clock would
		# report every ticket as fresh, which is exactly backwards from what this is for.
		# A bumped ticket's age freezes at the bump — otherwise last night's tickets all
		# read as hours late, and the column stops meaning anything.
		until = ticket.bumped_at if ticket.status == "Bumped" and ticket.bumped_at else now
		ticket["age_minutes"] = _minutes_between(ticket.fired_at, until)
		# Fired → ready is the number a kitchen is actually judged on. Blank until the
		# ticket is ready, because a half-cooked ticket has no ticket time yet.
		ticket["prep_minutes"] = _minutes_between(ticket.fired_at, ticket.ready_at)

		is_live = ticket.status in LIVE_STATUSES
		ticket["is_live"] = 1 if is_live else 0
		ticket["is_stale"] = 1 if is_live and ticket["age_minutes"] >= STALE_MINUTES else 0
		ticket["is_warn"] = (
			1
			if is_live
			and not ticket["is_stale"]
			and ticket["age_minutes"] >= WARN_MINUTES
			and ticket["age_minutes"] < LATE_MINUTES
			else 0
		)
		ticket["is_late"] = (
			1 if is_live and not ticket["is_stale"] and ticket["age_minutes"] >= LATE_MINUTES else 0
		)

		# The .js reads these to decide which buttons a row gets. Kept server-side so the
		# rules match the API's own guards rather than being re-derived in two places.
		allowed = ALLOWED_TRANSITIONS.get(ticket.status, ())
		ticket["next_status"] = NEXT_STATUS.get(ticket.status) or ""
		ticket["can_bump"] = 1 if "Bumped" in allowed and ticket["next_status"] != "Bumped" else 0
		# Ready → Preparing is the one legal *backward* move: a plate that came back off
		# the pass. Drawn as Recall rather than Start, or it reads as a second beginning.
		ticket["can_recall"] = 1 if ticket.status == "Ready" else 0
		ticket["actions"] = ""

	return tickets


def _items_by_ticket(names):
	rows = frappe.get_all(
		"RMS KDS Ticket Item",
		filters={"parent": ("in", names)},
		fields=[
			"parent",
			"item_code",
			"item_name",
			"qty",
			"status",
			"special_instructions",
			"modifier_summary",
		],
		order_by="parent asc, idx asc",
		limit_page_length=0,
	)

	by_ticket = {}
	for row in rows:
		by_ticket.setdefault(row.parent, []).append(row)

	return by_ticket


def _minutes_between(start, end):
	if not start or not end:
		return 0

	return max(int((end - start).total_seconds() // 60), 0)


def _summary(rows):
	live = [r for r in rows if r["is_live"]]
	late = [r for r in live if r["is_late"]]
	stale = [r for r in live if r["is_stale"]]
	# Only tickets that actually reached Ready have a ticket time; averaging in the ones
	# still cooking as zero would report a kitchen as twice as fast as it is.
	timed = [r for r in rows if r["prep_minutes"]]

	def count(status):
		return sum(1 for r in rows if r["status"] == status)

	return [
		{"value": len(rows), "label": _("Tickets"), "datatype": "Int", "indicator": "Blue"},
		{
			"value": count("Queued"),
			"label": _("Queued"),
			"datatype": "Int",
			"indicator": "Orange" if count("Queued") else "Green",
		},
		{"value": count("Preparing"), "label": _("Preparing"), "datatype": "Int", "indicator": "Blue"},
		# The pass, not the stove: these are plates going cold while nobody collects them.
		{
			"value": count("Ready"),
			"label": _("Waiting at Pass"),
			"datatype": "Int",
			"indicator": "Orange" if count("Ready") else "Green",
		},
		{
			"value": len(late),
			"label": _("Late {0}-{1} min").format(LATE_MINUTES, STALE_MINUTES),
			"datatype": "Int",
			"indicator": "Red" if late else "Green",
		},
		{
			"value": len(stale),
			"label": _("Stale > {0} min").format(STALE_MINUTES),
			"datatype": "Int",
			"indicator": "Gray" if stale else "Green",
		},
		{
			"value": flt(sum(r["prep_minutes"] for r in timed) / len(timed), 1) if timed else 0,
			"label": _("Avg Ticket Time (min)"),
			"datatype": "Float",
			"indicator": "Blue",
		},
	]


def _columns():
	return [
		# First, not last: this report exists to be acted on, and an action column pushed
		# off the right edge of a wide table is one nobody finds. `align` is explicit
		# because the datatable right-aligns this header otherwise, which reads as though
		# the buttons belong to the Ticket column beside it.
		{
			"fieldname": "actions",
			"label": _("Actions"),
			"fieldtype": "Data",
			"width": 230,
			"align": "left",
		},
		{
			"fieldname": "name",
			"label": _("Ticket"),
			"fieldtype": "Link",
			"options": "RMS KDS Ticket",
			"width": 170,
		},
		# 120, not 100: the status renders as an indicator pill, and "Preparing" was being
		# clipped mid-word by the pill's own padding.
		{
			"fieldname": "status",
			"label": _("Status"),
			"fieldtype": "Data",
			"width": 120,
			"align": "left",
		},
		{
			"fieldname": "station",
			"label": _("Station"),
			"fieldtype": "Link",
			"options": "RMS KDS Station",
			"width": 110,
		},
		{"fieldname": "table_number", "label": _("Table"), "fieldtype": "Data", "width": 80},
		# Near the front, not off the right edge: "which order is this" is the question the
		# floor asks the kitchen, and the answer has to be on screen without scrolling.
		{
			"fieldname": "order",
			"label": _("Order"),
			"fieldtype": "Link",
			"options": "RMS Order",
			"width": 150,
		},
		{"fieldname": "course", "label": _("Course"), "fieldtype": "Data", "width": 110},
		{"fieldname": "item_summary", "label": _("Items"), "fieldtype": "Data", "width": 280},
		{"fieldname": "notes", "label": _("Notes"), "fieldtype": "Data", "width": 220},
		{"fieldname": "pending_items", "label": _("Outstanding"), "fieldtype": "Int", "width": 100},
		{"fieldname": "total_qty", "label": _("Qty"), "fieldtype": "Float", "width": 70},
		{"fieldname": "age_minutes", "label": _("Age (min)"), "fieldtype": "Int", "width": 100},
		{"fieldname": "prep_minutes", "label": _("Ticket Time (min)"), "fieldtype": "Int", "width": 130},
		{"fieldname": "fired_at", "label": _("Fired"), "fieldtype": "Datetime", "width": 160},
		{"fieldname": "ready_at", "label": _("Ready"), "fieldtype": "Datetime", "width": 160},
		{"fieldname": "order_type", "label": _("Type"), "fieldtype": "Data", "width": 100},
	]
