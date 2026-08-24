# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Floor plan and table operations — FR-05, SRS.md §4.1."""

import json

import frappe
from frappe import _
from frappe.utils import flt, now_datetime

from rms.api.pos import _check_outlet_access


def _parse(payload):
	if isinstance(payload, str):
		return json.loads(payload)
	return payload


@frappe.whitelist()
def get_floor_plan(outlet: str):
	"""Floor areas with their tables and live order context, for the floor screen."""
	_check_outlet_access(outlet)

	areas = frappe.get_all(
		"RMS Floor Area",
		filters={"outlet": outlet, "is_active": 1},
		fields=["name", "area_name", "display_order"],
		order_by="display_order asc, area_name asc",
	)

	tables = frappe.get_all(
		"RMS Dining Table",
		filters={"outlet": outlet, "is_active": 1},
		fields=[
			"name",
			"table_number",
			"floor_area",
			"seating_capacity",
			"shape",
			"status",
			"current_active_order",
			"occupied_since",
			"current_server",
			"pos_x",
			"pos_y",
		],
		order_by="table_number asc",
	)

	order_names = [t.current_active_order for t in tables if t.current_active_order]
	orders = {}
	if order_names:
		orders = {
			o.name: o
			for o in frappe.get_all(
				"RMS Order",
				filters={"name": ("in", order_names)},
				fields=["name", "grand_total", "total_qty", "status", "order_time", "guest_count"],
			)
		}

	# Imported here rather than at module scope: reservation.py imports from pos.py,
	# which this module also imports, and a top-level import would make that a cycle.
	from rms.api.reservation import get_reservations_for_tables

	upcoming = get_reservations_for_tables(outlet, [t.name for t in tables])

	by_area = {}
	for table in tables:
		table["order"] = orders.get(table.current_active_order)
		table["upcoming_reservation"] = upcoming.get(table.name)
		by_area.setdefault(table.floor_area, []).append(table)

	for area in areas:
		area["tables"] = by_area.get(area.name, [])

	return areas


@frappe.whitelist()
def transfer_table(order: str, to_table: str):
	"""Move a live order to a different table (FR-05-003)."""
	doc = frappe.get_doc("RMS Order", order)
	_check_outlet_access(doc.outlet)

	if doc.docstatus != 1:
		frappe.throw(_("Only a submitted order can be transferred."))

	if doc.sales_invoice:
		frappe.throw(_("Order {0} is already settled.").format(order))

	target = frappe.get_doc("RMS Dining Table", to_table)
	if target.outlet != doc.outlet:
		frappe.throw(_("Table {0} belongs to a different outlet.").format(to_table))

	if target.current_active_order and target.current_active_order != order:
		frappe.throw(
			_("Table {0} already holds order {1}. Merge instead of transferring.").format(
				to_table, target.current_active_order
			)
		)

	from_table = doc.dining_table
	if from_table == to_table:
		return {"status": "success", "order": order, "table": to_table}

	if from_table:
		frappe.db.set_value(
			"RMS Dining Table",
			from_table,
			{
				"status": "Dirty",
				"current_active_order": None,
				"occupied_since": None,
				"current_server": None,
			},
		)

	doc.db_set("dining_table", to_table)
	frappe.db.set_value(
		"RMS Dining Table",
		to_table,
		{
			"status": "Occupied",
			"current_active_order": order,
			"occupied_since": now_datetime(),
			"current_server": doc.server,
		},
	)

	frappe.db.set_value("RMS KDS Ticket", {"order": order}, "dining_table", to_table)

	frappe.publish_realtime(  # nosemgrep - site-wide on purpose; each screen refetches its own outlet
		event="rms_table_transferred",
		message={"order": order, "from_table": from_table, "to_table": to_table, "outlet": doc.outlet},
		after_commit=True,
	)

	return {"status": "success", "order": order, "from_table": from_table, "table": to_table}


@frappe.whitelist()
def merge_tables(source_order: str, target_order: str):
	"""Fold one open tab into another, then cancel the emptied order.

	Item rows are copied onto the target so the kitchen history of the source order
	stays intact; the source is cancelled, which releases its table.
	"""
	source = frappe.get_doc("RMS Order", source_order)
	target = frappe.get_doc("RMS Order", target_order)
	_check_outlet_access(source.outlet)

	if source.outlet != target.outlet:
		frappe.throw(_("Cannot merge orders from different outlets."))

	for doc in (source, target):
		if doc.docstatus != 1:
			frappe.throw(_("Order {0} is not submitted.").format(doc.name))
		if doc.sales_invoice:
			frappe.throw(_("Order {0} is already settled.").format(doc.name))

	target.reload()
	idx_offset = len(target.items)

	for item in source.items:
		if item.is_voided:
			continue

		target.append(
			"items",
			{
				"item_code": item.item_code,
				"qty": item.qty,
				"rate": item.rate,
				"course": item.course,
				"seat_number": item.seat_number,
				"special_instructions": item.special_instructions,
				# Already cooked on the source ticket; do not re-fire to the kitchen.
				"is_fired": item.is_fired,
				"fired_at": item.fired_at,
				"kds_station": item.kds_station,
				"kds_status": item.kds_status,
			},
		)

	source_idx_map = {
		item.idx: idx_offset + position
		for position, item in enumerate([i for i in source.items if not i.is_voided], start=1)
	}

	for mod in source.item_modifiers:
		new_idx = source_idx_map.get(mod.item_row_idx)
		if not new_idx:
			continue

		target.append(
			"item_modifiers",
			{
				"item_row_idx": new_idx,
				"modifier_item": mod.modifier_item,
				"qty": mod.qty,
				"rate": mod.rate,
			},
		)

	target.flags.ignore_validate_update_after_submit = True
	target.save()

	frappe.db.set_value("RMS KDS Ticket", {"order": source.name}, "order", target.name)
	source.flags.ignore_links = True
	source.cancel()

	frappe.publish_realtime(  # nosemgrep - site-wide on purpose; each screen refetches its own outlet
		event="rms_tables_merged",
		message={"source": source.name, "target": target.name, "outlet": target.outlet},
		after_commit=True,
	)

	return {
		"status": "success",
		"order": target.name,
		"merged_from": source.name,
		"grand_total": flt(target.grand_total),
	}


@frappe.whitelist()
def update_table_status(table: str, status: str):
	"""Manual status change — chiefly Dirty -> Available after bussing."""
	doc = frappe.get_doc("RMS Dining Table", table)
	_check_outlet_access(doc.outlet)

	if status == "Available" and doc.current_active_order:
		frappe.throw(_("Table {0} still holds order {1}.").format(doc.table_number, doc.current_active_order))

	doc.status = status
	if status == "Available":
		doc.occupied_since = None
		doc.current_server = None

	doc.save()
	return {"status": "success", "table": table, "table_status": doc.status}


@frappe.whitelist()
def save_floor_layout(layout: str | list):
	"""Persist drag-and-drop table positions. ``layout`` is a list of
	``{"table": name, "pos_x": int, "pos_y": int}``."""
	rows = _parse(layout)

	for row in rows:
		doc = frappe.get_doc("RMS Dining Table", row["table"])
		_check_outlet_access(doc.outlet)
		frappe.db.set_value(
			"RMS Dining Table",
			row["table"],
			{"pos_x": row.get("pos_x") or 0, "pos_y": row.get("pos_y") or 0},
			update_modified=False,
		)

	return {"status": "success", "updated": len(rows)}
