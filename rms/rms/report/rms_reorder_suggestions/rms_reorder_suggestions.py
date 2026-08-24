# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""What the kitchen needs to order — FR-09-001, BP-05.

Thin wrapper over `rms.api.procurement.get_reorder_suggestions` so the same logic
drives the screen, the scheduled job and the API.
"""

import frappe
from frappe import _
from frappe.utils import flt

from rms.api.procurement import get_reorder_suggestions


def execute(filters=None):
	filters = frappe._dict(filters or {})
	if not filters.get("outlet"):
		frappe.throw(_("Select an outlet."))

	rows = get_reorder_suggestions(
		filters.outlet,
		history_days=filters.get("history_days"),
		cover_days=filters.get("cover_days"),
	)

	if filters.get("only_below_cover"):
		rows = [r for r in rows if r["urgency"] != "OK"]

	return _columns(), rows, None, None, _summary(rows)


def _summary(rows):
	critical = [r for r in rows if r["urgency"] == "Critical"]
	low = [r for r in rows if r["urgency"] == "Low"]

	return [
		{
			"value": len(critical),
			"label": _("Critical"),
			"datatype": "Int",
			"indicator": "Red",
		},
		{"value": len(low), "label": _("Low"), "datatype": "Int", "indicator": "Orange"},
		{
			"value": sum(flt(r["estimated_cost"]) for r in rows if r["urgency"] != "OK"),
			"label": _("Estimated Order Value"),
			"datatype": "Currency",
			"indicator": "Blue",
		},
	]


def _columns():
	return [
		{
			"fieldname": "item_code",
			"label": _("Item"),
			"fieldtype": "Link",
			"options": "Item",
			"width": 180,
		},
		{"fieldname": "item_name", "label": _("Name"), "fieldtype": "Data", "width": 170},
		{"fieldname": "uom", "label": _("UOM"), "fieldtype": "Data", "width": 70},
		{"fieldname": "actual_qty", "label": _("In Stock"), "fieldtype": "Float", "width": 100},
		{
			"fieldname": "ordered_qty",
			"label": _("On Order"),
			"fieldtype": "Float",
			"width": 100,
		},
		{
			"fieldname": "avg_daily_usage",
			"label": _("Daily Usage"),
			"fieldtype": "Float",
			"width": 110,
		},
		{
			"fieldname": "days_of_cover",
			"label": _("Days Left"),
			"fieldtype": "Float",
			"width": 100,
		},
		{
			"fieldname": "suggested_qty",
			"label": _("Order Qty"),
			"fieldtype": "Float",
			"width": 110,
		},
		{
			"fieldname": "estimated_cost",
			"label": _("Est. Cost"),
			"fieldtype": "Currency",
			"width": 120,
		},
		{"fieldname": "urgency", "label": _("Urgency"), "fieldtype": "Data", "width": 100},
	]
