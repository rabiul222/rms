# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Active orders, with the actions for each one on the row itself.

The `rms-orders` board is the screen for this during service: five columns, glanceable
from across a pass counter, refreshing itself. It is deliberately not a work queue — you
cannot sort it, filter it by server, or see what is outstanding.

This is the same orders as a report, for the times you need to *work through* them rather
than watch them: a shift that will not close, a table that never cleared, an audit of who
is holding bills open. Every row carries its own Open / Pay / Split / Receipt / Cancel
buttons, so the list is also the thing you act on — see the `formatter` in the .js.

Reads only. Every button routes to the till or to the form, which is where the shift, the
drawer and the permission checks already live.
"""

import frappe
from frappe import _
from frappe.utils import cint, flt, now_datetime

#: Orders still needing someone's attention. Mirrors `rms.api.pos.OPEN_ORDER_STATUSES` —
#: `Billed` is open, because the guest has the bill but nobody has taken the money.
OPEN_STATUSES = ("Draft", "In Progress", "Ready", "Served", "Billed")

#: Beyond this, an unpaid order is not merely old — someone has forgotten it. Same
#: threshold the board uses for its late marker.
LATE_MINUTES = 20
STALE_MINUTES = 60


def execute(filters=None):
	filters = frappe._dict(filters or {})
	_validate(filters)

	rows = _get_orders(filters)
	return _columns(), rows, None, None, _summary(rows)


def _validate(filters):
	if not filters.get("outlet"):
		frappe.throw(_("Select an outlet."))

	if not frappe.has_permission("RMS Restaurant Outlet", doc=filters.outlet):
		raise frappe.PermissionError

	# Unpaid orders are few, so they need no date bound. Settled ones are the whole
	# trading history, and pulling a fortnight of it into a datatable by accident is a
	# slow page and a confusing one.
	if cint(filters.get("include_settled")) and not (filters.get("from_date") or filters.get("to_date")):
		frappe.throw(_("Set a date range when including settled orders."))


def _get_orders(filters):
	conditions = {"outlet": filters.outlet, "docstatus": ("<", 2)}

	if filters.get("status"):
		conditions["status"] = filters.status
	elif not cint(filters.get("include_settled")):
		conditions["status"] = ("in", OPEN_STATUSES)

	if filters.get("order_type"):
		conditions["order_type"] = filters.order_type

	if filters.get("server"):
		conditions["server"] = filters.server

	# One key per fieldname, so the two bounds have to be combined rather than assigned
	# twice — a second `conditions["order_time"] = ...` silently discards the first.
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
			"order_type",
			"order_source",
			"dining_table",
			"customer_name",
			"guest_count",
			"server",
			"total_qty",
			"grand_total",
			"paid_amount",
			"outstanding_amount",
			"sales_invoice",
			"split_from",
			"order_time",
		],
		order_by="order_time desc",
		limit_page_length=0,
	)

	tables = {
		t.name: t.table_number
		for t in frappe.get_all(
			"RMS Dining Table", filters={"outlet": filters.outlet}, fields=["name", "table_number"]
		)
	}

	now = now_datetime()
	for order in orders:
		# Computed here, not in the browser: a terminal with a wrong clock would report
		# every order as fresh, which is exactly backwards from what this column is for.
		order["age_minutes"] = int((now - order.order_time).total_seconds() // 60) if order.order_time else 0
		order["table_number"] = tables.get(order.dining_table) or ""
		is_unsettled = not order.sales_invoice
		order["is_stale"] = 1 if is_unsettled and order.age_minutes >= STALE_MINUTES else 0
		order["is_late"] = (
			1 if is_unsettled and not order["is_stale"] and order.age_minutes >= LATE_MINUTES else 0
		)
		# The .js reads these to decide which buttons a row gets. Kept server-side so the
		# rules match the API's own guards rather than being re-derived in two places.
		order["can_settle"] = 1 if order.docstatus == 1 and not order.sales_invoice else 0
		order["actions"] = ""

	return orders


def _summary(rows):
	unpaid = [r for r in rows if r["can_settle"]]
	late = [r for r in rows if r["is_late"]]
	stale = [r for r in rows if r["is_stale"]]

	return [
		{"value": len(rows), "label": _("Orders"), "datatype": "Int", "indicator": "Blue"},
		{
			"value": len(unpaid),
			"label": _("Awaiting Payment"),
			"datatype": "Int",
			"indicator": "Orange" if unpaid else "Green",
		},
		{
			"value": sum(flt(r["outstanding_amount"]) for r in unpaid),
			"label": _("Value Outstanding"),
			"datatype": "Currency",
			"indicator": "Orange" if unpaid else "Green",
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
	]


def _columns():
	return [
		# First, not last: this report exists to be acted on, and an action column pushed
		# off the right edge of a wide table is one nobody finds. `align` is explicit
		# because the datatable right-aligns this header otherwise, which reads as though
		# the buttons belong to the Order column beside it.
		{
			"fieldname": "actions",
			"label": _("Actions"),
			"fieldtype": "Data",
			"width": 260,
			"align": "left",
		},
		{
			"fieldname": "name",
			"label": _("Order"),
			"fieldtype": "Link",
			"options": "RMS Order",
			"width": 150,
		},
		# 130, not 110: the status renders as an indicator pill, and "In Progress" was
		# being clipped mid-word by the pill's own padding.
		{
			"fieldname": "status",
			"label": _("Status"),
			"fieldtype": "Data",
			"width": 130,
			"align": "left",
		},
		{"fieldname": "table_number", "label": _("Table"), "fieldtype": "Data", "width": 90},
		{"fieldname": "age_minutes", "label": _("Age"), "fieldtype": "Int", "width": 100},
		{"fieldname": "outstanding_amount", "label": _("Due"), "fieldtype": "Currency", "width": 120},
		{"fieldname": "order_type", "label": _("Type"), "fieldtype": "Data", "width": 100},
		{"fieldname": "customer_name", "label": _("Guest"), "fieldtype": "Data", "width": 150},
		{"fieldname": "total_qty", "label": _("Qty"), "fieldtype": "Float", "width": 70},
		{"fieldname": "grand_total", "label": _("Total"), "fieldtype": "Currency", "width": 120},
		{"fieldname": "paid_amount", "label": _("Paid"), "fieldtype": "Currency", "width": 120},
		{"fieldname": "order_time", "label": _("Opened"), "fieldtype": "Datetime", "width": 160},
		{
			"fieldname": "server",
			"label": _("Server"),
			"fieldtype": "Link",
			"options": "User",
			"width": 150,
		},
		{
			"fieldname": "split_from",
			"label": _("Split From"),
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
		{"fieldname": "order_source", "label": _("Source"), "fieldtype": "Data", "width": 90},
	]
