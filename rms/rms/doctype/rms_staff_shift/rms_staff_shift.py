# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

import frappe
from frappe import _
from frappe.model.document import Document
from frappe.utils import flt, get_datetime, now_datetime, time_diff_in_hours

OPEN_STATUS = "Clocked In"


class RMSStaffShift(Document):
	def validate(self):
		self.validate_times()
		self.set_hourly_rate()
		self.calculate_cost()
		self.set_status()

	def before_insert(self):
		self.validate_not_already_on_duty()

	def validate_times(self):
		if not self.clock_in:
			self.clock_in = now_datetime()

		if self.clock_out and get_datetime(self.clock_out) <= get_datetime(self.clock_in):
			frappe.throw(_("Clock out must be after clock in."))

	def validate_not_already_on_duty(self):
		# Only a *new open* shift can clash. Back-filling a completed shift (payroll
		# correction, imported timesheet) must not be blocked by today's open one.
		if self.clock_out:
			return

		existing = frappe.db.exists(
			"RMS Staff Shift",
			{"outlet": self.outlet, "user": self.user, "status": OPEN_STATUS},
		)
		if existing:
			frappe.throw(_("{0} is already clocked in at this outlet ({1}).").format(self.user, existing))

	def set_hourly_rate(self):
		"""Fall back to the linked Employee's cost so payroll stays the source of truth."""
		if flt(self.hourly_rate) or not self.employee:
			return

		ctc = frappe.db.get_value("Employee", self.employee, "ctc")
		if ctc:
			# CTC is annual; approximate an hourly cost over a 2080-hour year.
			self.hourly_rate = flt(ctc) / 2080.0

	def calculate_cost(self):
		if not self.clock_out:
			self.hours_worked = 0
			self.labour_cost = 0
			return

		self.hours_worked = flt(
			time_diff_in_hours(get_datetime(self.clock_out), get_datetime(self.clock_in)), 2
		)
		self.labour_cost = flt(self.hours_worked) * flt(self.hourly_rate)

	def set_status(self):
		if self.status == "Cancelled":
			return

		self.status = "Clocked Out" if self.clock_out else OPEN_STATUS

	def clock_out_now(self, when=None):
		if self.status != OPEN_STATUS:
			frappe.throw(_("{0} is not currently clocked in.").format(self.user))

		self.clock_out = when or now_datetime()
		self.save()

		frappe.publish_realtime(  # nosemgrep - site-wide on purpose; each screen refetches its own outlet
			event="rms_staff_clocked_out",
			message={"shift": self.name, "user": self.user, "outlet": self.outlet},
			after_commit=True,
		)
		return self


def get_open_shift(outlet, user=None):
	return frappe.db.get_value(
		"RMS Staff Shift",
		{"outlet": outlet, "user": user or frappe.session.user, "status": OPEN_STATUS},
		["name", "clock_in", "staff_role"],
		as_dict=True,
	)


def get_labour_cost(outlet, from_datetime, to_datetime):
	"""Total labour cost and hours for a window, for the prime-cost report."""
	row = frappe.db.sql(
		"""
		SELECT SUM(hours_worked) AS hours, SUM(labour_cost) AS cost, COUNT(name) AS shifts
		FROM `tabRMS Staff Shift`
		WHERE outlet = %(outlet)s
		  AND status = 'Clocked Out'
		  AND clock_in >= %(from_datetime)s
		  AND clock_in <= %(to_datetime)s
		""",
		{"outlet": outlet, "from_datetime": from_datetime, "to_datetime": to_datetime},
		as_dict=True,
	)

	row = row[0] if row else frappe._dict()
	return {
		"hours": flt(row.get("hours")),
		"cost": flt(row.get("cost")),
		"shifts": row.get("shifts") or 0,
	}
