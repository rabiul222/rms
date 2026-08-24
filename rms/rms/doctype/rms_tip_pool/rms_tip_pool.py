# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Tip pooling — FR-10-002.

Tips are collected on orders as a liability, never as revenue. A pool gathers every
tip settled inside a window and splits it across the staff who were on the floor,
by hours worked, an equal split, or role points.
"""

import frappe
from frappe import _
from frappe.model.document import Document
from frappe.utils import flt, get_datetime

#: Relative weights for the "Role Points" method. Front of house handles the guest,
#: so it carries more of the pool than support roles — adjust to house policy.
ROLE_POINTS = {
	"Server": 10.0,
	"Cashier": 8.0,
	"Host": 6.0,
	"Runner": 5.0,
	"Chef": 4.0,
	"Kitchen": 3.0,
	"Manager": 0.0,
}


class RMSTipPool(Document):
	def validate(self):
		self.validate_window()
		self.collected_tips = get_collected_tips(self.outlet, self.from_datetime, self.to_datetime)
		self.build_entries()

	def validate_window(self):
		if get_datetime(self.to_datetime) <= get_datetime(self.from_datetime):
			frappe.throw(_("The window must end after it starts."))

		if self.status == "Distributed":
			frappe.throw(
				_("Tip pool {0} is already distributed. Cancel it to make changes.").format(self.name)
			)

	def build_entries(self):
		shifts = get_shifts_in_window(self.outlet, self.from_datetime, self.to_datetime)

		self.set("entries", [])
		if not shifts:
			self.total_distributed = 0
			return

		weights = [(shift, self.get_weight(shift)) for shift in shifts]
		total_weight = sum(w for _shift, w in weights)

		if not total_weight:
			# Every eligible person scored zero (e.g. managers only): nothing to split.
			self.total_distributed = 0
			return

		pool = flt(self.collected_tips)
		distributed = 0.0

		for shift, weight in weights:
			share = weight / total_weight
			amount = flt(pool * share, 2)
			distributed += amount

			self.append(
				"entries",
				{
					"staff_shift": shift.name,
					"user": shift.user,
					"staff_role": shift.staff_role,
					"hours_worked": shift.hours_worked,
					"weight": weight,
					"share_percentage": share * 100,
					"tip_amount": amount,
				},
			)

		# Rounding each share can lose a cent or two; give the remainder to the
		# largest share rather than letting the pool silently not add up.
		remainder = flt(pool - distributed, 2)
		if remainder and self.entries:
			largest = max(self.entries, key=lambda e: flt(e.tip_amount))
			largest.tip_amount = flt(largest.tip_amount) + remainder

		self.total_distributed = sum(flt(e.tip_amount) for e in self.entries)

	def get_weight(self, shift):
		if self.distribution_method == "Equal Split":
			return 1.0

		if self.distribution_method == "Role Points":
			return ROLE_POINTS.get(shift.staff_role, 1.0)

		return flt(shift.hours_worked)

	def distribute(self):
		"""Write each share onto its Staff Shift and lock the pool."""
		if self.status == "Distributed":
			frappe.throw(_("Tip pool {0} is already distributed.").format(self.name))

		if not self.entries:
			frappe.throw(_("Nothing to distribute: no clocked-out staff in this window."))

		for entry in self.entries:
			frappe.db.set_value("RMS Staff Shift", entry.staff_shift, "tip_share", flt(entry.tip_amount))

		self.db_set("status", "Distributed")

		frappe.publish_realtime(  # nosemgrep - site-wide on purpose; each screen refetches its own outlet
			event="rms_tips_distributed",
			message={"pool": self.name, "outlet": self.outlet, "total": self.total_distributed},
			after_commit=True,
		)
		return self

	def on_cancel(self):
		for entry in self.entries:
			frappe.db.set_value("RMS Staff Shift", entry.staff_shift, "tip_share", 0)
		self.db_set("status", "Cancelled")


def get_collected_tips(outlet, from_datetime, to_datetime):
	"""Tips on settled orders in the window."""
	total = frappe.db.sql(
		"""
		SELECT SUM(tip_amount)
		FROM `tabRMS Order`
		WHERE outlet = %(outlet)s
		  AND docstatus = 1
		  AND order_time >= %(from_datetime)s
		  AND order_time <= %(to_datetime)s
		""",
		{"outlet": outlet, "from_datetime": from_datetime, "to_datetime": to_datetime},
	)
	return flt(total[0][0]) if total and total[0][0] else 0.0


def get_shifts_in_window(outlet, from_datetime, to_datetime):
	"""Clocked-out staff whose shift overlaps the window at all."""
	return frappe.db.sql(
		"""
		SELECT name, user, staff_role, hours_worked
		FROM `tabRMS Staff Shift`
		WHERE outlet = %(outlet)s
		  AND status = 'Clocked Out'
		  AND clock_in < %(to_datetime)s
		  AND clock_out > %(from_datetime)s
		ORDER BY clock_in ASC
		""",
		{"outlet": outlet, "from_datetime": from_datetime, "to_datetime": to_datetime},
		as_dict=True,
	)
