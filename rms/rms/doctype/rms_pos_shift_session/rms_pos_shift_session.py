# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

import frappe
from frappe import _
from frappe.model.document import Document
from frappe.utils import flt, now_datetime

#: Modes of payment treated as physical cash for drawer reconciliation.
CASH_MODE_TYPE = "Cash"


class RMSPOSShiftSession(Document):
	def validate(self):
		if not self.opening_time:
			self.opening_time = now_datetime()

	def before_submit(self):
		self.validate_no_other_open_session()
		self.status = "Open"

	def on_cancel(self):
		self.validate_no_submitted_orders()
		# See RMS Order.on_cancel — a bare assignment in `on_cancel` never reaches the row,
		# which would leave a cancelled shift reading "Open" and blocking the next one
		# through `validate_no_other_open_session`.
		self.db_set("status", "Cancelled", update_modified=False)

	# ------------------------------------------------------------- guardrails ---

	def validate_no_other_open_session(self):
		existing = frappe.db.exists(
			"RMS POS Shift Session",
			{
				"outlet": self.outlet,
				"user": self.user,
				"status": "Open",
				"docstatus": 1,
				"name": ("!=", self.name),
			},
		)
		if existing:
			frappe.throw(
				_("{0} already has an open shift ({1}) at outlet {2}. Close it first.").format(
					self.user, existing, self.outlet
				)
			)

	def validate_no_submitted_orders(self):
		count = frappe.db.count("RMS Order", {"shift_session": self.name, "docstatus": 1})
		if count:
			frappe.throw(
				_("Cannot cancel shift {0}: {1} submitted order(s) reference it.").format(self.name, count)
			)

	# ------------------------------------------------------------------ close ---

	def close_shift(self, counted_cash=None, payment_counts=None, closing_notes=None):
		"""Reconcile tenders and lock the shift.

		``payment_counts`` is ``{mode_of_payment: counted_amount}``. Cash is handled
		separately through ``counted_cash`` because the drawer also holds the opening
		float, which is not sales revenue.
		"""
		if self.docstatus != 1:
			frappe.throw(_("Shift {0} must be submitted before it can be closed.").format(self.name))

		if self.status == "Closed":
			frappe.throw(_("Shift {0} is already closed.").format(self.name))

		expected = self.get_expected_tenders()
		payment_counts = payment_counts or {}

		self.set("payment_reconciliation", [])
		for mode, expected_amount in sorted(expected["by_mode"].items()):
			counted = flt(payment_counts.get(mode, 0.0))
			self.append(
				"payment_reconciliation",
				{
					"mode_of_payment": mode,
					"expected_amount": expected_amount,
					"counted_amount": counted,
					"difference": counted - flt(expected_amount),
				},
			)

		self.total_orders = expected["order_count"]
		self.total_sales = expected["total_sales"]
		self.total_refunds = expected["total_refunds"]

		self.expected_cash = flt(self.opening_float_cash) + flt(expected["cash_sales"])
		if counted_cash is not None:
			self.counted_cash = flt(counted_cash)
		self.cash_variance = flt(self.counted_cash) - flt(self.expected_cash)

		if closing_notes:
			self.closing_notes = closing_notes

		self.status = "Closed"
		self.closing_time = now_datetime()
		self.save()

		frappe.publish_realtime(  # nosemgrep - site-wide on purpose; each screen refetches its own outlet
			event="rms_shift_closed",
			message={"shift": self.name, "outlet": self.outlet, "variance": self.cash_variance},
			after_commit=True,
		)

		return self

	def get_expected_tenders(self):
		"""Sum submitted order payments for this shift, split by mode of payment."""
		rows = frappe.db.sql(
			"""
			SELECT p.mode_of_payment AS mode, SUM(p.amount) AS amount
			FROM `tabRMS Order Payment` p
			INNER JOIN `tabRMS Order` o ON o.name = p.parent
			WHERE o.shift_session = %(shift)s
			  AND o.docstatus = 1
			GROUP BY p.mode_of_payment
			""",
			{"shift": self.name},
			as_dict=True,
		)

		by_mode = {row.mode: flt(row.amount) for row in rows if row.mode}

		cash_modes = set()
		if by_mode:
			cash_modes = set(
				frappe.get_all(
					"Mode of Payment",
					filters={"name": ("in", list(by_mode)), "type": CASH_MODE_TYPE},
					pluck="name",
				)
			)

		totals = frappe.db.sql(
			"""
			SELECT COUNT(name) AS order_count, SUM(grand_total) AS total_sales
			FROM `tabRMS Order`
			WHERE shift_session = %(shift)s AND docstatus = 1
			""",
			{"shift": self.name},
			as_dict=True,
		)
		totals = totals[0] if totals else frappe._dict()

		return {
			"by_mode": by_mode,
			"cash_sales": sum(amount for mode, amount in by_mode.items() if mode in cash_modes),
			"order_count": totals.get("order_count") or 0,
			"total_sales": flt(totals.get("total_sales")),
			"total_refunds": 0.0,
		}
