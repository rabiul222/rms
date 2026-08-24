# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Reordering and procurement — FR-09, BP-05.

Stock leaves the kitchen through recipes (Stage 8) and never comes back on its own.
This module answers the only question a chef actually asks — *what do I need to order,
and how urgently* — and turns the answer into a draft ERPNext Material Request.

The signal is **days of cover**, not a static reorder level: knowing there are two days
of beef left is far more actionable than knowing stock dipped below 50. Cover is
computed from real outward movement, which includes logged wastage, so it reflects what
the kitchen genuinely burns rather than what the recipes predict.
"""

from datetime import date

import frappe
from frappe import _
from frappe.utils import add_days, cint, flt, nowdate

from rms.api.pos import _check_outlet_access

DEFAULT_HISTORY_DAYS = 14
DEFAULT_COVER_DAYS = 7

#: Days of remaining cover below which an item is called out.
CRITICAL_DAYS = 2.0


@frappe.whitelist()
def get_reorder_suggestions(outlet: str, history_days: int | None = None, cover_days: int | None = None):
	"""What to buy for one outlet, worst first.

	Only stocked items that the outlet has actually consumed in the window are
	considered — a kitchen should not be prompted to reorder something it never uses.
	"""
	_check_outlet_access(outlet)

	settings = _get_settings(outlet, history_days, cover_days)
	usage = _get_usage(settings)
	if not usage:
		return []

	stock = _get_stock(settings.warehouse, list(usage))
	suggestions = []

	for item_code, consumed in usage.items():
		on_hand = flt(stock.get(item_code, {}).get("actual_qty"))
		# `ordered_qty` is what a Purchase Order has committed; `indented_qty` is what
		# a Material Request has asked for. Both are stock already on its way, and
		# ignoring the second would re-suggest yesterday's request every single day.
		on_order = flt(stock.get(item_code, {}).get("ordered_qty")) + flt(
			stock.get(item_code, {}).get("indented_qty")
		)
		daily = flt(consumed["qty"]) / settings.history_days

		if daily <= 0:
			continue

		# Stock already on a purchase order counts towards cover, or every run
		# would re-suggest the same thing.
		available = on_hand + on_order
		cover = available / daily
		target = daily * settings.cover_days
		shortfall = target - available

		suggestions.append(
			{
				"item_code": item_code,
				"item_name": consumed["item_name"],
				"uom": consumed["uom"],
				"actual_qty": on_hand,
				"ordered_qty": on_order,
				"avg_daily_usage": flt(daily, 3),
				"days_of_cover": flt(cover, 1),
				"suggested_qty": flt(max(shortfall, 0), 2),
				"urgency": _urgency(cover, settings.cover_days),
				"valuation_rate": flt(stock.get(item_code, {}).get("valuation_rate")),
				"estimated_cost": flt(
					max(shortfall, 0) * flt(stock.get(item_code, {}).get("valuation_rate")), 2
				),
			}
		)

	suggestions.sort(key=lambda row: row["days_of_cover"])
	return suggestions


def _urgency(cover, cover_days):
	if cover <= CRITICAL_DAYS:
		return "Critical"
	if cover < cover_days:
		return "Low"
	return "OK"


def _get_settings(outlet, history_days, cover_days):
	doc = frappe.get_cached_doc("RMS Restaurant Outlet", outlet)
	if not doc.warehouse:
		frappe.throw(_("Outlet {0} has no warehouse.").format(outlet))

	history = cint(history_days) or cint(doc.reorder_history_days) or DEFAULT_HISTORY_DAYS
	cover = cint(cover_days) or cint(doc.reorder_cover_days) or DEFAULT_COVER_DAYS

	return frappe._dict(
		outlet=outlet,
		company=doc.company,
		warehouse=doc.warehouse,
		supplier=doc.default_supplier,
		history_days=history,
		cover_days=cover,
		from_date=add_days(nowdate(), -history),
	)


def _get_usage(settings):
	"""Outward movement per item over the history window.

	Stock Reconciliation is excluded on purpose. A stocktake write-off is a
	correction, not demand — counting it would spike the forecast every time
	someone fixes a number, and the buyer would over-order off the back of it.
	Genuine recurring loss still shows up in the RMS Stock Variance report.
	"""
	rows = frappe.db.sql(
		"""
		SELECT sle.item_code, i.item_name, i.stock_uom AS uom,
			SUM(-sle.actual_qty) AS qty
		FROM `tabStock Ledger Entry` sle
		INNER JOIN `tabItem` i ON i.name = sle.item_code
		WHERE sle.is_cancelled = 0
		  AND sle.warehouse = %(warehouse)s
		  AND sle.actual_qty < 0
		  AND sle.voucher_type != 'Stock Reconciliation'
		  AND sle.posting_date >= %(from_date)s
		  AND i.is_stock_item = 1
		  AND i.disabled = 0
		GROUP BY sle.item_code, i.item_name, i.stock_uom
		HAVING SUM(-sle.actual_qty) > 0
		""",
		{"warehouse": settings.warehouse, "from_date": settings.from_date},
		as_dict=True,
	)
	return {row.item_code: row for row in rows}


def _get_stock(warehouse, item_codes):
	if not item_codes:
		return {}

	rows = frappe.get_all(
		"Bin",
		filters={"warehouse": warehouse, "item_code": ("in", item_codes)},
		fields=["item_code", "actual_qty", "ordered_qty", "indented_qty", "valuation_rate"],
	)
	return {row.item_code: row for row in rows}


# ------------------------------------------------------------------ requests ---


@frappe.whitelist()
def create_material_request(
	outlet: str, items: str | list | None = None, schedule_date: str | date | None = None
):
	"""Raise a **draft** Material Request. Nothing is ordered until a human submits it.

	``items`` may be omitted, in which case every Critical/Low suggestion is used.
	"""
	_check_outlet_access(outlet)

	settings = _get_settings(outlet, None, None)
	rows = _resolve_rows(outlet, items)

	if not rows:
		frappe.throw(_("Nothing to request: no item is below its cover target."))

	request = frappe.new_doc("Material Request")
	request.update(
		{
			"material_request_type": "Purchase",
			"company": settings.company,
			"transaction_date": nowdate(),
			"schedule_date": schedule_date or add_days(nowdate(), 1),
			"rms_outlet": outlet,
		}
	)

	for row in rows:
		request.append(
			"items",
			{
				"item_code": row["item_code"],
				"qty": flt(row["suggested_qty"]),
				"warehouse": settings.warehouse,
				"schedule_date": schedule_date or add_days(nowdate(), 1),
			},
		)

	request.flags.ignore_permissions = True
	request.insert()

	return {
		"status": "success",
		"material_request": request.name,
		"item_count": len(request.items),
		"docstatus": request.docstatus,
	}


def _resolve_rows(outlet, items):
	"""Accept explicit rows from the UI, or fall back to everything below cover."""
	if items:
		if isinstance(items, str):
			items = frappe.parse_json(items)

		return [
			{"item_code": row["item_code"], "suggested_qty": flt(row.get("suggested_qty"))}
			for row in items
			if flt(row.get("suggested_qty")) > 0
		]

	return [
		row
		for row in get_reorder_suggestions(outlet)
		if row["urgency"] in ("Critical", "Low") and row["suggested_qty"] > 0
	]


def auto_create_reorder_requests():
	"""Scheduled daily: raise draft requests for outlets that opted in (FR-09-001).

	Each outlet is isolated so one misconfigured branch cannot stop the rest.
	"""
	created = []

	for outlet in frappe.get_all(
		"RMS Restaurant Outlet", filters={"is_active": 1, "auto_reorder": 1}, pluck="name"
	):
		if _has_open_request(outlet):
			# Yesterday's draft is still sitting there; do not pile more on top.
			continue

		try:
			result = create_material_request(outlet)
			created.append(result["material_request"])
			frappe.db.commit()
		except Exception:
			frappe.db.rollback()
			frappe.log_error(
				title=f"RMS auto-reorder failed: {outlet}"[:140],
				message=frappe.get_traceback(),
			)

	return created


def _has_open_request(outlet):
	return bool(
		frappe.db.exists(
			"Material Request",
			{"rms_outlet": outlet, "docstatus": 0},
		)
	)


@frappe.whitelist()
def get_open_requests(outlet: str):
	"""Draft and submitted requests still awaiting goods, for the outlet dashboard."""
	_check_outlet_access(outlet)

	return frappe.get_all(
		"Material Request",
		filters={"rms_outlet": outlet, "docstatus": ("<", 2)},
		fields=["name", "transaction_date", "schedule_date", "status", "docstatus"],
		order_by="transaction_date desc",
		limit=20,
	)
