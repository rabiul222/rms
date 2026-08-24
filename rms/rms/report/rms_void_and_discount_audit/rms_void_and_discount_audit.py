# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Void and discount audit — FR-20-002, EC-20.

Voids and discounts are the two levers a dishonest employee can pull without
touching the cash drawer, so both land in one chronological view with the
responsible user on every line.
"""

import frappe
from frappe import _
from frappe.utils import flt


def execute(filters=None):
	filters = frappe._dict(filters or {})
	_validate(filters)

	rows = _get_voids(filters) + _get_discounts(filters)
	rows.sort(key=lambda r: r["order_time"] or "", reverse=True)

	return _columns(), rows, None, None, _summary(rows)


def _validate(filters):
	if not filters.get("outlet"):
		frappe.throw(_("Select an outlet."))

	if not frappe.has_permission("RMS Restaurant Outlet", doc=filters.outlet):
		raise frappe.PermissionError


def _conditions(filters, alias="o"):
	conditions = [f"{alias}.outlet = %(outlet)s", f"{alias}.docstatus = 1"]
	if filters.get("from_date"):
		conditions.append(f"DATE({alias}.order_time) >= %(from_date)s")
	if filters.get("to_date"):
		conditions.append(f"DATE({alias}.order_time) <= %(to_date)s")
	if filters.get("user"):
		conditions.append(f"{alias}.server = %(user)s")
	return " AND ".join(conditions)


def _get_voids(filters):
	rows = frappe.db.sql(  # nosemgrep - interpolates hardcoded identifiers only; every value is bound
		f"""
		SELECT
			o.order_time,
			o.name AS rms_order,
			o.server AS user,
			o.dining_table AS dining_table,
			oi.item_code,
			oi.qty,
			oi.amount,
			oi.void_reason AS reason
		FROM `tabRMS Order Item` oi
		INNER JOIN `tabRMS Order` o ON o.name = oi.parent
		WHERE {_conditions(filters)} AND oi.is_voided = 1
		""",
		filters,
		as_dict=True,
	)

	for row in rows:
		row["entry_type"] = _("Void")

	return rows


def _get_discounts(filters):
	rows = frappe.db.sql(  # nosemgrep - interpolates hardcoded identifiers only; every value is bound
		f"""
		SELECT
			o.order_time,
			o.name AS rms_order,
			o.server AS user,
			o.dining_table AS dining_table,
			o.discount_amount AS amount,
			o.grand_total
		FROM `tabRMS Order` o
		WHERE {_conditions(filters)} AND o.discount_amount > 0
		""",
		filters,
		as_dict=True,
	)

	for row in rows:
		row["entry_type"] = _("Discount")
		row["reason"] = _("{0}% off grand total").format(
			round(flt(row.amount) / (flt(row.grand_total) + flt(row.amount)) * 100, 1)
			if flt(row.grand_total) + flt(row.amount)
			else 0
		)

	return rows


def _summary(rows):
	"""Per-user totals are the point of the report: threshold breaches stand out."""
	voids = [r for r in rows if r["entry_type"] == _("Void")]
	discounts = [r for r in rows if r["entry_type"] == _("Discount")]

	by_user = {}
	for row in rows:
		by_user[row["user"]] = by_user.get(row["user"], 0.0) + flt(row["amount"])

	worst = max(by_user.items(), key=lambda kv: kv[1], default=(None, 0.0))

	return [
		{"value": len(voids), "label": _("Voided Lines"), "datatype": "Int", "indicator": "Red"},
		{
			"value": sum(flt(r["amount"]) for r in voids),
			"label": _("Voided Value"),
			"datatype": "Currency",
			"indicator": "Red",
		},
		{
			"value": len(discounts),
			"label": _("Discounted Orders"),
			"datatype": "Int",
			"indicator": "Orange",
		},
		{
			"value": sum(flt(r["amount"]) for r in discounts),
			"label": _("Discounted Value"),
			"datatype": "Currency",
			"indicator": "Orange",
		},
		{
			"value": worst[1],
			"label": _("Highest by {0}").format(worst[0] or _("n/a")),
			"datatype": "Currency",
			"indicator": "Blue",
		},
	]


def _columns():
	return [
		{
			"fieldname": "order_time",
			"label": _("When"),
			"fieldtype": "Datetime",
			"width": 160,
		},
		{"fieldname": "entry_type", "label": _("Type"), "fieldtype": "Data", "width": 90},
		{
			"fieldname": "rms_order",
			"label": _("Order"),
			"fieldtype": "Link",
			"options": "RMS Order",
			"width": 160,
		},
		{
			"fieldname": "user",
			"label": _("User"),
			"fieldtype": "Link",
			"options": "User",
			"width": 160,
		},
		{
			"fieldname": "dining_table",
			"label": _("Table"),
			"fieldtype": "Link",
			"options": "RMS Dining Table",
			"width": 140,
		},
		{
			"fieldname": "item_code",
			"label": _("Item"),
			"fieldtype": "Link",
			"options": "Item",
			"width": 160,
		},
		{"fieldname": "qty", "label": _("Qty"), "fieldtype": "Float", "width": 70},
		{"fieldname": "amount", "label": _("Amount"), "fieldtype": "Currency", "width": 120},
		{"fieldname": "reason", "label": _("Reason"), "fieldtype": "Data", "width": 260},
	]
