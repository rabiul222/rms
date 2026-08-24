# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""What the table QR codes are actually doing — FR-12.

The channel is unlike every other one in the app: nobody on the payroll takes the order,
and under `Menu + Ordering (Staff Approval)` nothing is cooked until a member of staff
presses Accept. That creates two questions no existing report can answer, and this exists
for them:

1. **Is the gate working, or is it the bottleneck?** A guest who taps send sits looking at
   "waiting for staff to confirm" until somebody notices the violet column. `Waited` is the
   headline column and the summary carries the average and the worst — if those climb, the
   approval step is costing more than it saves and the outlet should move to
   `Menu + Ordering`.
2. **Is it worth having?** Volume per day, value ordered, and how often staff turn orders
   down and why.

`RMS Active Orders` deliberately does not answer either. It is a live work queue over every
channel and drops an order the moment it is paid, so the QR history — the part worth
judging the feature on — is exactly what it does not keep.

Reads only, like every report here.
"""

import frappe
from frappe import _
from frappe.utils import cint, flt, get_datetime, getdate, now_datetime

#: Past this, a guest has stopped assuming the kitchen is busy and started assuming the
#: restaurant has forgotten them. Chosen to match the board's own late marker rather than
#: invented separately, so the two screens do not disagree about what "slow" means.
SLOW_APPROVAL_MINUTES = 5

#: A scanned order ends up in exactly one of these. They are not `RMS Order.status` values —
#: status answers "where is this order", and the question here is "what did staff do about
#: it", which is the axis this channel is judged on.
OUTCOMES = ("Awaiting Approval", "Accepted", "Merged", "Turned Down")


def execute(filters=None):
	filters = frappe._dict(filters or {})
	_validate(filters)

	rows = _get_rows(filters)
	return _columns(), rows, None, _chart(rows), _summary(rows)


def _validate(filters):
	if not filters.get("outlet"):
		frappe.throw(_("Select an outlet."))

	if not frappe.has_permission("RMS Restaurant Outlet", doc=filters.outlet):
		raise frappe.PermissionError

	if filters.get("from_date") and filters.get("to_date"):
		if getdate(filters.from_date) > getdate(filters.to_date):
			frappe.throw(_("From Date is after To Date."))


def _outcome(row):
	"""What staff did about this order, derived from where it ended up.

	Order matters. A merged draft is `docstatus 0` like one still waiting, and a turned-down
	one is too — `reject_guest_order` retires a draft rather than cancelling the document,
	because the guest's phone polls it by name and a deleted order reads as a fault. So the
	two resolved states have to be tested before the bare draft case.
	"""
	if row.status == "Merged" or row.merged_into:
		return "Merged"
	if row.status == "Cancelled" or row.docstatus == 2:
		return "Turned Down"
	if row.docstatus == 0:
		return "Awaiting Approval"
	return "Accepted"


def _get_rows(filters):
	conditions = {"outlet": filters.outlet, "order_source": "QR"}

	if filters.get("dining_table"):
		conditions["dining_table"] = filters.dining_table

	if filters.get("qr_decided_by"):
		conditions["qr_decided_by"] = filters.qr_decided_by

	# One key per fieldname, so the two bounds are combined rather than assigned twice — a
	# second `conditions["order_time"] = ...` silently discards the first.
	start = f"{filters.get('from_date')} 00:00:00"
	end = f"{filters.get('to_date')} 23:59:59"
	if filters.get("from_date") and filters.get("to_date"):
		conditions["order_time"] = ("between", [start, end])
	elif filters.get("from_date"):
		conditions["order_time"] = (">=", start)
	elif filters.get("to_date"):
		conditions["order_time"] = ("<=", end)

	orders = frappe.get_all(
		"RMS Order",
		filters=conditions,
		fields=[
			"name",
			"docstatus",
			"status",
			"dining_table",
			"total_qty",
			"grand_total",
			"guest_notes",
			"merged_into",
			"sales_invoice",
			"order_time",
			"qr_decided_at",
			"qr_decided_by",
		],
		order_by="order_time desc",
		limit_page_length=0,
	)
	if not orders:
		return []

	tables = {
		t.name: t.table_number
		for t in frappe.get_all(
			"RMS Dining Table", filters={"outlet": filters.outlet}, fields=["name", "table_number"]
		)
	}
	reasons = _decline_reasons([o.name for o in orders])
	pending = _pending_items([o.name for o in orders])

	now = now_datetime()
	rows = []
	for order in orders:
		order["outcome"] = _outcome(order)

		if filters.get("outcome") and order["outcome"] != filters.outcome:
			continue

		order["table_number"] = tables.get(order.dining_table) or ""
		order["pending_items"] = pending.get(order.name, 0)
		order["decline_reason"] = reasons.get(order.name, "") if order["outcome"] == "Turned Down" else ""

		# How long the guest sat watching "waiting for staff to confirm". Still-waiting
		# orders are measured against now, so the number keeps climbing while nobody acts —
		# a frozen 0 on the one row that needs attention would be the wrong way round.
		#
		# Computed here rather than in the browser because a terminal with a wrong clock
		# would report every wait as instant, which is exactly backwards from what this is
		# for. Left empty where there was no decision to wait for: an outlet on
		# `Menu + Ordering` never gated the order, and reporting that as a 0-minute approval
		# would put fictional speed into the average.
		waited = None
		if order.qr_decided_at and order.order_time:
			waited = (get_datetime(order.qr_decided_at) - get_datetime(order.order_time)).total_seconds()
		elif order["outcome"] == "Awaiting Approval" and order.order_time:
			waited = (now - get_datetime(order.order_time)).total_seconds()

		order["waited_minutes"] = int(waited // 60) if waited is not None else None
		order["is_slow"] = (
			1
			if order["waited_minutes"] is not None and order["waited_minutes"] >= SLOW_APPROVAL_MINUTES
			else 0
		)
		order["is_waiting"] = 1 if order["outcome"] == "Awaiting Approval" else 0

		# The .js reads these to decide which buttons a row gets. Kept server-side so the
		# rules match the API's own guards rather than being re-derived in two places —
		# same arrangement as `RMS Active Orders.can_settle`.
		# Approvable either as a whole order nobody has accepted, or as a live bill carrying
		# a round the guest added afterwards. `settle_order` refuses the second case until
		# it is resolved, so Pay is withheld there for the same reason.
		order["can_approve"] = 1 if order["outcome"] == "Awaiting Approval" or order["pending_items"] else 0
		order["can_settle"] = (
			1 if order.docstatus == 1 and not order.sales_invoice and not order["pending_items"] else 0
		)
		order["actions"] = ""

		rows.append(order)

	return rows


def _pending_items(names):
	"""Rounds a guest added to a bill that was already accepted, per order.

	Grouped in one query rather than counted per row — the same reason
	`_decline_reasons` is: a per-row lookup is how a report that was fine on a demo site
	takes ten seconds on a real one.
	"""
	if not names:
		return {}

	counts = {}
	# Counted in Python: `frappe.get_all` rejects a SQL function written as a string in
	# `fields`, and the set of unapproved rows is small by construction.
	for parent in frappe.get_all(
		"RMS Order Item",
		filters={"parent": ("in", names), "awaiting_approval": 1, "is_voided": 0},
		pluck="parent",
	):
		counts[parent] = counts.get(parent, 0) + 1

	return counts


def _decline_reasons(names):
	"""The reason typed into the Turn down prompt, which `reject_guest_order` stores.

	It lives in a Comment rather than a field because it is an audit note, not order data.
	Fetched for the whole page in one query — a per-row lookup here is the classic way a
	report that was fine on a demo site takes ten seconds on a real one.
	"""
	if not names:
		return {}

	reasons = {}
	for comment in frappe.get_all(
		"Comment",
		filters={
			"reference_doctype": "RMS Order",
			"reference_name": ("in", names),
			"comment_type": "Info",
		},
		fields=["reference_name", "content"],
		order_by="creation asc",
	):
		marker = _("Guest order turned down: {0}").format("")
		if comment.content and comment.content.startswith(marker):
			reasons[comment.reference_name] = comment.content[len(marker) :]

	return reasons


def _summary(rows):
	waiting = [r for r in rows if r["outcome"] == "Awaiting Approval" or r["pending_items"]]
	declined = [r for r in rows if r["outcome"] == "Turned Down"]

	# Only real decisions count toward the averages. A still-waiting order's clock has not
	# stopped, so folding it in would drag the average down every time the page is refreshed
	# — the metric would improve by being looked at.
	decided = [r["waited_minutes"] for r in rows if r["waited_minutes"] is not None and not r["is_waiting"]]
	average = sum(decided) / len(decided) if decided else 0
	longest = max(decided) if decided else 0

	# Merged rounds are QR trade even though another order carries the money, so they count
	# here. Turned-down and still-waiting orders do not: nothing was sold. Accepted and
	# merged never overlap, so nothing is counted twice — a merged draft keeps the
	# `grand_total` of its own lines only, and the target was billed separately.
	ordered = sum(flt(r["grand_total"]) for r in rows if r["outcome"] in ("Accepted", "Merged"))

	return [
		{"value": len(rows), "label": _("Scanned Orders"), "datatype": "Int", "indicator": "Blue"},
		{
			"value": len(waiting),
			"label": _("Awaiting Approval"),
			"datatype": "Int",
			"indicator": "Orange" if waiting else "Green",
		},
		{
			"value": round(average, 1),
			"label": _("Avg Wait (min)"),
			"datatype": "Float",
			"indicator": "Red" if average >= SLOW_APPROVAL_MINUTES else "Green",
		},
		{
			"value": longest,
			"label": _("Longest Wait (min)"),
			"datatype": "Int",
			"indicator": "Red" if longest >= SLOW_APPROVAL_MINUTES else "Green",
		},
		{
			"value": len(declined),
			"label": _("Turned Down"),
			"datatype": "Int",
			"indicator": "Red" if declined else "Green",
		},
		{"value": ordered, "label": _("Value Ordered"), "datatype": "Currency", "indicator": "Blue"},
	]


def _chart(rows):
	"""Orders per day, accepted against turned down.

	The one question a table of rows answers badly: is anybody actually scanning the cards,
	and is that going up or down. A fortnight of this is what decides whether the printed
	menus were worth it.
	"""
	if not rows:
		return None

	by_day = {}
	for row in rows:
		if not row.get("order_time"):
			continue
		day = str(getdate(row["order_time"]))
		bucket = by_day.setdefault(day, {"kept": 0, "declined": 0})
		if row["outcome"] == "Turned Down":
			bucket["declined"] += 1
		else:
			bucket["kept"] += 1

	labels = sorted(by_day)
	if not labels:
		return None

	return {
		"data": {
			"labels": labels,
			"datasets": [
				{"name": _("Kept"), "values": [by_day[d]["kept"] for d in labels]},
				{"name": _("Turned down"), "values": [by_day[d]["declined"] for d in labels]},
			],
		},
		"type": "bar",
		"colors": ["#059669", "#e11d48"],
		"barOptions": {"stacked": 1},
	}


def _columns():
	return [
		# First, not last. This report is read during service as well as after it — the
		# Awaiting Approval rows are live work — and an action column pushed off the right
		# edge of a twelve-column table is one nobody finds.
		{
			"fieldname": "actions",
			"label": _("Actions"),
			"fieldtype": "Data",
			"width": 260,
			"align": "left",
		},
		{"fieldname": "outcome", "label": _("Outcome"), "fieldtype": "Data", "width": 150, "align": "left"},
		{
			"fieldname": "name",
			"label": _("Order"),
			"fieldtype": "Link",
			"options": "RMS Order",
			"width": 150,
		},
		{"fieldname": "table_number", "label": _("Table"), "fieldtype": "Data", "width": 90},
		{"fieldname": "order_time", "label": _("Scanned"), "fieldtype": "Datetime", "width": 160},
		# Immediately after Scanned, because the pair is the point of the report: when the
		# guest asked, and how long they were left asking.
		{"fieldname": "waited_minutes", "label": _("Waited (min)"), "fieldtype": "Int", "width": 110},
		{
			"fieldname": "qr_decided_by",
			"label": _("Decided By"),
			"fieldtype": "Link",
			"options": "User",
			"width": 150,
		},
		{"fieldname": "total_qty", "label": _("Qty"), "fieldtype": "Float", "width": 70},
		# Nonzero means food on this bill is priced but has not reached the pass, which is
		# also why the row offers Accept while showing an outcome of Accepted.
		{
			"fieldname": "pending_items",
			"label": _("To Approve"),
			"fieldtype": "Int",
			"width": 100,
		},
		{"fieldname": "grand_total", "label": _("Value"), "fieldtype": "Currency", "width": 120},
		# Wide, and deliberately so. This is the only screen in the app that shows a guest
		# note next to the order it belongs to, and it is where allergies arrive.
		{"fieldname": "guest_notes", "label": _("Guest Note"), "fieldtype": "Data", "width": 240},
		{"fieldname": "decline_reason", "label": _("Reason"), "fieldtype": "Data", "width": 200},
		{
			"fieldname": "merged_into",
			"label": _("Merged Into"),
			"fieldtype": "Link",
			"options": "RMS Order",
			"width": 150,
		},
		{
			"fieldname": "sales_invoice",
			"label": _("Invoice"),
			"fieldtype": "Link",
			"options": "Sales Invoice",
			"width": 170,
		},
	]
