# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Theoretical vs actual ingredient usage — FR-08-003, BG-03.

*Theoretical* is what the recipes say the sales should have consumed: the sum of the
Material Issues that RMS itself raised against orders.

*Actual* is every outward stock movement for the same item and warehouse in the
period — RMS issues plus manual wastage entries, transfers out and reconciliation
write-offs.

The gap between them is unexplained consumption: over-portioning, spoilage that was
never logged, or theft. A gap of zero means the kitchen is portioning exactly to
recipe, which in practice never happens — BG-03 targets under 1.5%.
"""

import frappe
from frappe import _
from frappe.utils import flt


def execute(filters=None):
	filters = frappe._dict(filters or {})
	_validate(filters)

	warehouse = frappe.db.get_value("RMS Restaurant Outlet", filters.outlet, "warehouse")
	if not warehouse:
		frappe.throw(_("Outlet {0} has no warehouse.").format(filters.outlet))

	filters.warehouse = warehouse

	theoretical = _get_theoretical(filters)
	actual = _get_actual(filters)

	rows = []
	for item_code in sorted(set(theoretical) | set(actual)):
		theo = flt(theoretical.get(item_code, {}).get("qty"))
		act = flt(actual.get(item_code, {}).get("qty"))
		variance = act - theo

		rows.append(
			{
				"item_code": item_code,
				"item_name": (
					theoretical.get(item_code, {}).get("item_name")
					or actual.get(item_code, {}).get("item_name")
				),
				"uom": (theoretical.get(item_code, {}).get("uom") or actual.get(item_code, {}).get("uom")),
				"theoretical_qty": theo,
				"actual_qty": act,
				"variance_qty": variance,
				"variance_percentage": (variance / theo * 100) if theo else 0.0,
				"variance_value": variance * flt(frappe.db.get_value("Item", item_code, "valuation_rate")),
			}
		)

	rows.sort(key=lambda r: abs(r["variance_value"]), reverse=True)
	return _columns(), rows


def _validate(filters):
	if not filters.get("outlet"):
		frappe.throw(_("Select an outlet."))

	if not frappe.has_permission("RMS Restaurant Outlet", doc=filters.outlet):
		raise frappe.PermissionError


def _date_conditions(field):
	return f"""
		AND (%(from_date)s IS NULL OR {field} >= %(from_date)s)
		AND (%(to_date)s IS NULL OR {field} <= %(to_date)s)
	"""


def _get_theoretical(filters):
	"""Only Stock Entries that RMS raised against an order count as recipe usage."""
	rows = frappe.db.sql(  # nosemgrep - interpolates hardcoded identifiers only; every value is bound
		f"""
		SELECT sed.item_code, sed.item_name, sed.uom, SUM(sed.qty) AS qty
		FROM `tabStock Entry Detail` sed
		INNER JOIN `tabStock Entry` se ON se.name = sed.parent
		INNER JOIN `tabRMS Order` o ON o.name = se.rms_order
		WHERE se.docstatus = 1
			AND o.outlet = %(outlet)s
			AND sed.s_warehouse = %(warehouse)s
			{_date_conditions("se.posting_date")}
		GROUP BY sed.item_code, sed.item_name, sed.uom
		""",
		{
			"outlet": filters.outlet,
			"warehouse": filters.warehouse,
			"from_date": filters.get("from_date"),
			"to_date": filters.get("to_date"),
		},
		as_dict=True,
	)
	return {r.item_code: r for r in rows}


def _get_actual(filters):
	"""Every outward movement from the warehouse, whatever raised it."""
	rows = frappe.db.sql(  # nosemgrep - interpolates hardcoded identifiers only; every value is bound
		f"""
		SELECT
			sle.item_code,
			i.item_name,
			i.stock_uom AS uom,
			SUM(-sle.actual_qty) AS qty
		FROM `tabStock Ledger Entry` sle
		INNER JOIN `tabItem` i ON i.name = sle.item_code
		WHERE sle.is_cancelled = 0
			AND sle.warehouse = %(warehouse)s
			AND sle.actual_qty < 0
			{_date_conditions("sle.posting_date")}
		GROUP BY sle.item_code, i.item_name, i.stock_uom
		""",
		{
			"warehouse": filters.warehouse,
			"from_date": filters.get("from_date"),
			"to_date": filters.get("to_date"),
		},
		as_dict=True,
	)
	return {r.item_code: r for r in rows}


def _columns():
	return [
		{
			"fieldname": "item_code",
			"label": _("Item"),
			"fieldtype": "Link",
			"options": "Item",
			"width": 180,
		},
		{"fieldname": "item_name", "label": _("Name"), "fieldtype": "Data", "width": 180},
		{"fieldname": "uom", "label": _("UOM"), "fieldtype": "Data", "width": 70},
		{
			"fieldname": "theoretical_qty",
			"label": _("Theoretical"),
			"fieldtype": "Float",
			"width": 110,
		},
		{"fieldname": "actual_qty", "label": _("Actual"), "fieldtype": "Float", "width": 110},
		{
			"fieldname": "variance_qty",
			"label": _("Variance"),
			"fieldtype": "Float",
			"width": 110,
		},
		{
			"fieldname": "variance_percentage",
			"label": _("Variance %"),
			"fieldtype": "Percent",
			"width": 110,
		},
		{
			"fieldname": "variance_value",
			"label": _("Variance Value"),
			"fieldtype": "Currency",
			"width": 130,
		},
	]
