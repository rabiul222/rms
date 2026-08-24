# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Menu engineering: what sells, what earns, and what to do about it.

Implements FR-15-002 and the food-cost half of BG-03. Each dish is placed on the
classic popularity x profitability grid:

	Star      — sells well, earns well            keep it, feature it
	Plowhorse — sells well, earns poorly          re-cost or shrink the portion
	Puzzle    — sells poorly, earns well          promote it, move it up the menu
	Dog       — sells poorly, earns poorly        drop it

"Sells well" is measured against a share threshold rather than the plain average,
because with N dishes the average share is 1/N and almost half the menu would sit
exactly on the line. The conventional 70% of the equal share is used instead.

Revenue counts the **dish only** (`RMS Order Item.amount`), not `net_amount`: paid
modifiers carry costs that are not in the dish's recipe, so folding their revenue in
would flatter the food-cost percentage. Modifier sales are therefore out of scope
here — they still reach the Sales Invoice as their own lines.
"""

import frappe
from frappe import _
from frappe.utils import flt

#: A dish counts as popular at 70% of what an equal share of sales would be.
POPULARITY_FACTOR = 0.7

CLASSIFICATION = {
	(True, True): "Star",
	(True, False): "Plowhorse",
	(False, True): "Puzzle",
	(False, False): "Dog",
}


def execute(filters=None):
	filters = frappe._dict(filters or {})
	_validate(filters)

	rows = _get_item_sales(filters)
	if not rows:
		return _columns(), []

	costs = _get_recipe_costs([r.item_code for r in rows])
	total_qty = sum(flt(r.qty_sold) for r in rows) or 1.0

	for row in rows:
		row["unit_cost"] = flt(costs.get(row.item_code))
		row["total_cost"] = row["unit_cost"] * flt(row.qty_sold)
		row["gross_margin"] = flt(row.revenue) - row["total_cost"]
		row["unit_margin"] = row["gross_margin"] / flt(row.qty_sold) if row.qty_sold else 0.0
		row["food_cost_percentage"] = row["total_cost"] / flt(row.revenue) * 100 if flt(row.revenue) else 0.0
		row["popularity_percentage"] = flt(row.qty_sold) / total_qty * 100

	# Only dishes with a costed recipe can be judged on profitability; an uncosted
	# dish would look infinitely profitable and pollute the average.
	costed = [r for r in rows if r["unit_cost"]]
	average_margin = sum(r["unit_margin"] for r in costed) / len(costed) if costed else 0.0
	popularity_threshold = 100.0 / len(rows) * POPULARITY_FACTOR

	for row in rows:
		if not row["unit_cost"]:
			row["classification"] = _("No Recipe")
			continue

		popular = row["popularity_percentage"] >= popularity_threshold
		profitable = row["unit_margin"] >= average_margin
		row["classification"] = _(CLASSIFICATION[(popular, profitable)])

	rows.sort(key=lambda r: flt(r["gross_margin"]), reverse=True)
	return _columns(), rows


def _validate(filters):
	if not filters.get("outlet"):
		frappe.throw(_("Select an outlet."))

	if not frappe.has_permission("RMS Restaurant Outlet", doc=filters.outlet):
		raise frappe.PermissionError


def _get_item_sales(filters):
	conditions = ["o.outlet = %(outlet)s", "o.docstatus = 1", "oi.is_voided = 0"]
	if filters.get("from_date"):
		conditions.append("DATE(o.order_time) >= %(from_date)s")
	if filters.get("to_date"):
		conditions.append("DATE(o.order_time) <= %(to_date)s")
	if filters.get("item_group"):
		conditions.append("i.item_group = %(item_group)s")

	return frappe.db.sql(  # nosemgrep - interpolates hardcoded identifiers only; every value is bound
		f"""
		SELECT
			oi.item_code,
			oi.item_name,
			i.item_group,
			SUM(oi.qty) AS qty_sold,
			SUM(oi.amount) AS revenue
		FROM `tabRMS Order Item` oi
		INNER JOIN `tabRMS Order` o ON o.name = oi.parent
		INNER JOIN `tabItem` i ON i.name = oi.item_code
		WHERE {" AND ".join(conditions)}
		GROUP BY oi.item_code, oi.item_name, i.item_group
		HAVING SUM(oi.qty) > 0
		""",
		filters,
		as_dict=True,
	)


def _get_recipe_costs(item_codes):
	if not item_codes:
		return {}

	rows = frappe.get_all(
		"RMS Recipe",
		filters={"menu_item": ("in", item_codes), "is_active": 1},
		fields=["menu_item", "total_cost"],
	)
	return {row.menu_item: flt(row.total_cost) for row in rows}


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
		{
			"fieldname": "item_group",
			"label": _("Group"),
			"fieldtype": "Link",
			"options": "Item Group",
			"width": 120,
		},
		{"fieldname": "qty_sold", "label": _("Qty Sold"), "fieldtype": "Float", "width": 90},
		{
			"fieldname": "popularity_percentage",
			"label": _("Popularity %"),
			"fieldtype": "Percent",
			"width": 110,
		},
		{"fieldname": "revenue", "label": _("Revenue"), "fieldtype": "Currency", "width": 120},
		{
			"fieldname": "unit_cost",
			"label": _("Cost / Unit"),
			"fieldtype": "Currency",
			"width": 110,
		},
		{
			"fieldname": "total_cost",
			"label": _("Total Cost"),
			"fieldtype": "Currency",
			"width": 120,
		},
		{
			"fieldname": "gross_margin",
			"label": _("Gross Margin"),
			"fieldtype": "Currency",
			"width": 130,
		},
		{
			"fieldname": "food_cost_percentage",
			"label": _("Food Cost %"),
			"fieldtype": "Percent",
			"width": 110,
		},
		{
			"fieldname": "classification",
			"label": _("Classification"),
			"fieldtype": "Data",
			"width": 120,
		},
	]
