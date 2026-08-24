# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

import frappe


def execute():
	"""Give every outlet that predates QR configuration an explicit, safe mode.

	Two upgrade rules, and both are choices rather than conveniences:

	``qr_self_order_mode`` lands on **Staff Approval**, not on Odoo's ``nothing`` default.
	Odoo can default self-ordering to off because it is a feature you opt into; here QR
	ordering already works on every site — ``backfill_table_qr_tokens`` gave every table a
	code — so defaulting to off would silently break a live feature and strand printed
	cards. Approval is the safe direction to fail: orders still arrive, they just wait for
	a human. An operator who wants the old straight-to-kitchen behaviour picks
	``Menu + Ordering``; OPERATIONS.md §3 says where.

	``qr_limit_categories`` lands on 0, so an upgraded site keeps showing its whole menu.
	The alternative — an empty restriction list read as "restrict to nothing" — would
	empty every table card at once.

	Written as UPDATEs rather than ``doc.save()`` because saving an outlet re-runs
	``validate_warehouse_company``, and a site whose warehouse company drifted has no
	business being blocked from a defaults patch.
	"""
	frappe.db.sql(
		"""UPDATE `tabRMS Restaurant Outlet`
		SET qr_self_order_mode = 'Menu + Ordering (Staff Approval)'
		WHERE IFNULL(qr_self_order_mode, '') = ''"""
	)

	frappe.db.sql(
		"""UPDATE `tabRMS Restaurant Outlet`
		SET qr_limit_categories = 0
		WHERE qr_limit_categories IS NULL"""
	)
