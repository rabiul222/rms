# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Repair cancelled orders and shifts whose `status` was never written.

`RMS Order.on_cancel` and `RMS POS Shift Session.on_cancel` used to set `self.status`
directly. Cancelling a document runs `before_cancel` → `db_update` → `on_cancel`, and skips
`validate` (where `set_status` lives) altogether, so that assignment landed *after* the row
had been written and was discarded. The document ended up at `docstatus = 2` carrying
whatever status it held while live.

The consequence is not cosmetic: every screen and report that filters on `status` rather
than `docstatus` — the orders board, the live-order count, the sales reports — kept counting
a cancelled order as though it were still in service. A cancelled shift reading "Open" is
worse, because `validate_no_other_open_session` then refuses to let the same user open the
next one.

The controllers now use `db_set`. This backfills the rows written before that fix.
"""

import frappe


def execute():
	for doctype in ("RMS Order", "RMS POS Shift Session"):
		if not frappe.db.exists("DocType", doctype):
			continue

		stale = frappe.get_all(
			doctype,
			filters={"docstatus": 2, "status": ("!=", "Cancelled")},
			pluck="name",
		)
		for name in stale:
			frappe.db.set_value(doctype, name, "status", "Cancelled", update_modified=False)

		if stale:
			print(f"fix_cancelled_status: repaired {len(stale)} {doctype}")
