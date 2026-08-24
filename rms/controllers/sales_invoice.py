# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Sales Invoice lifecycle concerns that belong to RMS."""

import frappe


def unlink_rms_order(doc, method=None):
	"""Detach the originating RMS Order before its invoice is cancelled.

	Frappe refuses to cancel a document that something still links to, so a settled
	restaurant order would otherwise permanently block a void or refund. Clearing the
	link first also puts the order back into a re-settleable state: the food was still
	served, but it is no longer paid for.
	"""
	rms_order = doc.get("rms_order")
	if not rms_order:
		return

	if not frappe.db.exists("RMS Order", rms_order):
		return

	frappe.db.set_value(
		"RMS Order",
		rms_order,
		{
			"sales_invoice": None,
			"status": "Billed",
			"paid_amount": 0,
			"change_amount": 0,
			"outstanding_amount": frappe.db.get_value("RMS Order", rms_order, "grand_total"),
		},
		update_modified=False,
	)

	frappe.publish_realtime(  # nosemgrep - site-wide on purpose; each screen refetches its own outlet
		event="rms_order_unsettled",
		message={"order": rms_order, "invoice": doc.name},
		after_commit=True,
	)
