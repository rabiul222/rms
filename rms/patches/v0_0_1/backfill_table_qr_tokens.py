# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

import frappe


def execute():
	"""Give every existing dining table a QR token.

	``validate`` mints one for new tables, but existing rows are never re-validated, so
	without this they would each carry NULL — and ``qr_token`` is unique, which in MariaDB
	permits many NULLs. Every one of those tables would simply have no working QR code.

	Written with ``db_set``-style updates rather than ``doc.save()`` because saving a table
	runs ``validate_active_order_consistency``, and a site mid-service can legitimately hold
	tables this patch has no business rejecting.
	"""
	tables = frappe.get_all(
		"RMS Dining Table",
		filters={"qr_token": ("in", (None, ""))},
		pluck="name",
	)

	for name in tables:
		frappe.db.set_value(
			"RMS Dining Table",
			name,
			"qr_token",
			frappe.generate_hash(length=32),
			update_modified=False,
		)
