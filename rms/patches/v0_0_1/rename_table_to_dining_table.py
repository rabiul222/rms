# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

import frappe
from frappe.model.utils.rename_field import rename_field

#: DocTypes that carried a Link field literally named ``table``.
AFFECTED = (
	"RMS Order",
	"RMS KDS Ticket",
	"RMS Reservation",
	"RMS Waitlist",
)


def execute():
	"""Rename the ``table`` field to ``dining_table``.

	``table`` is unusable as a fieldname in Frappe. ``CHILD_TABLE_FIELD_PATTERN`` in
	``frappe/database/query.py`` is ``^[`"]?tab([\\w\\s]+)[`"]?\\.(...)$`` — it is anchored,
	so any fieldname starting with the literal ``tab`` is read as ``tab`` + a doctype name.
	``table.table_number`` therefore parsed as child table ``le``, and Frappe emitted
	``LEFT JOIN `table``` against a table that does not exist. That broke the whole list
	view (``frappe.desk.reportview.get`` 404s with "DocType le not found") and every
	``get_all`` that reached through the link, including Report Builder columns.

	Runs post_model_sync, so the new column already exists and ``rename_field`` copies
	values across rather than renaming in place.
	"""
	for doctype in AFFECTED:
		if not frappe.db.table_exists(doctype):
			continue

		# Nothing to carry over if the old column is already gone (fresh install).
		if not frappe.db.has_column(doctype, "table"):
			continue

		rename_field(doctype, "table", "dining_table")
		frappe.db.sql_ddl(f"ALTER TABLE `tab{doctype}` DROP COLUMN `table`")

	frappe.clear_cache()
