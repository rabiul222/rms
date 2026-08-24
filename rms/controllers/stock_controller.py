# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Recipe-driven stock depletion — FR-08-002, BP-06, BG-03.

Selling a burger consumes the burger's ingredients, not the burger. When an RMS-backed
Sales Invoice is submitted, every line is expanded through its `RMS Recipe` and the
resulting raw materials are issued from the outlet's warehouse as one `Stock Entry`
of type `Material Issue`.

**Failure here must never roll back a sale.** A kitchen running out of theoretical stock
is a reporting problem, recoverable by Stock Reconciliation; a cashier unable to take
payment is a business outage. The depletion therefore runs inside a savepoint: if it
fails, the sub-transaction is rolled back, the error is logged, and the invoice stands.
"""

from datetime import date

import frappe
from frappe import _
from frappe.utils import flt

from rms.rms.doctype.rms_recipe.rms_recipe import get_recipe_for_item

SAVEPOINT = "rms_recipe_depletion"


def deplete_recipe_stock(doc, method=None):
	"""Sales Invoice `on_submit` hook."""
	context = _get_context(doc)
	if not context:
		return

	if frappe.db.exists("Stock Entry", {"rms_order": context.rms_order, "docstatus": 1}):
		# Amended or re-submitted invoice; the original issue still stands.
		return

	frappe.db.savepoint(SAVEPOINT)
	try:
		entry = _make_material_issue(doc, context)
	except Exception:
		frappe.db.rollback(save_point=SAVEPOINT)
		frappe.log_error(
			title=f"RMS depletion failed: {doc.name}"[:140],
			message=frappe.get_traceback(),
		)
		frappe.msgprint(
			_(
				"Sale posted, but recipe stock depletion failed for {0}. "
				"The invoice is unaffected; check the Error Log and correct stock with a "
				"Stock Reconciliation."
			).format(doc.name),
			title=_("Stock Not Depleted"),
			indicator="orange",
			alert=True,
		)
		return None

	frappe.db.release_savepoint(SAVEPOINT)
	return entry


def reverse_recipe_stock(doc, method=None):
	"""Sales Invoice `on_cancel` hook — cancel the issue that mirrored this sale."""
	rms_order = getattr(doc, "rms_order", None)
	if not rms_order:
		return

	for name in frappe.get_all("Stock Entry", filters={"rms_order": rms_order, "docstatus": 1}, pluck="name"):
		entry = frappe.get_doc("Stock Entry", name)
		entry.flags.ignore_permissions = True
		entry.cancel()


# ------------------------------------------------------------------ internals ---


def _get_context(doc):
	"""Resolve the RMS order and outlet behind a Sales Invoice, if any."""
	rms_order = getattr(doc, "rms_order", None)
	if not rms_order:
		return None

	outlet_name = frappe.db.get_value("RMS Order", rms_order, "outlet")
	if not outlet_name:
		return None

	outlet = frappe.get_cached_doc("RMS Restaurant Outlet", outlet_name)
	if not outlet.deplete_stock_on_sale:
		return None

	if not outlet.warehouse:
		return None

	return frappe._dict(rms_order=rms_order, outlet=outlet)


def _collect_ingredients(doc):
	"""Expand invoice lines into aggregated raw-material demand.

	Two menu items sharing an ingredient produce one issue row, not two, so the
	Stock Entry stays readable and valuation is computed once.
	"""
	demand = {}

	for line in doc.items:
		for ingredient in get_recipe_for_item(line.item_code):
			qty = flt(ingredient["effective_qty"]) * flt(line.qty)
			if qty <= 0:
				continue

			key = (ingredient["raw_material_item"], ingredient.get("uom"))
			demand[key] = demand.get(key, 0.0) + qty

	return demand


def _make_material_issue(doc, context):
	demand = _collect_ingredients(doc)
	if not demand:
		# Nothing on this invoice has a recipe — normal for resale items.
		return None

	entry = frappe.new_doc("Stock Entry")
	entry.update(
		{
			"stock_entry_type": "Material Issue",
			"purpose": "Material Issue",
			"company": context.outlet.company,
			"posting_date": doc.posting_date,
			"set_posting_time": 1,
			"rms_order": context.rms_order,
			"remarks": _("Recipe depletion for {0}").format(doc.name),
		}
	)

	for (item_code, uom), qty in sorted(demand.items(), key=lambda kv: kv[0][0]):
		row = {
			"item_code": item_code,
			"qty": qty,
			"s_warehouse": context.outlet.warehouse,
			"cost_center": context.outlet.cost_center,
		}
		if uom:
			row["uom"] = uom

		entry.append("items", row)

	entry.flags.ignore_permissions = True
	entry.insert()
	entry.submit()

	return entry


@frappe.whitelist()
def get_theoretical_usage(outlet: str, from_date: str | date, to_date: str | date):
	"""Raw material issued by RMS sales in a window — the theoretical side of the
	theoretical-vs-actual variance in FR-08-003."""
	if not frappe.has_permission("RMS Restaurant Outlet", doc=outlet):
		raise frappe.PermissionError

	return frappe.db.sql(
		"""
		SELECT sed.item_code, sed.item_name, sed.uom,
			SUM(sed.qty) AS issued_qty, SUM(sed.amount) AS issued_value
		FROM `tabStock Entry Detail` sed
		INNER JOIN `tabStock Entry` se ON se.name = sed.parent
		INNER JOIN `tabRMS Order` o ON o.name = se.rms_order
		WHERE se.docstatus = 1
		  AND o.outlet = %(outlet)s
		  AND se.posting_date BETWEEN %(from_date)s AND %(to_date)s
		GROUP BY sed.item_code, sed.item_name, sed.uom
		ORDER BY issued_value DESC
		""",
		{"outlet": outlet, "from_date": from_date, "to_date": to_date},
		as_dict=True,
	)
