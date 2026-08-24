# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

import frappe
from frappe import _
from frappe.model.document import Document
from frappe.utils import add_to_date, cint, get_datetime, now_datetime

#: Statuses that actually hold a table against other bookings.
BLOCKING_STATUSES = ("Confirmed", "Seated")

#: Statuses past which a reservation no longer occupies the calendar.
CLOSED_STATUSES = ("Completed", "No Show", "Cancelled")


class RMSReservation(Document):
	def validate(self):
		self.set_end_datetime()
		self.validate_party_size()
		self.validate_table()
		self.validate_no_double_booking()

	def on_update(self):
		self.sync_table_status()

	def set_end_datetime(self):
		self.end_datetime = add_to_date(
			get_datetime(self.reservation_datetime), minutes=cint(self.duration_minutes)
		)

	def validate_party_size(self):
		if cint(self.party_size) < 1:
			frappe.throw(_("Party size must be at least 1."))

	def validate_table(self):
		if not self.dining_table:
			return

		table = frappe.db.get_value(
			"RMS Dining Table", self.dining_table, ["outlet", "seating_capacity"], as_dict=True
		)

		if table.outlet != self.outlet:
			frappe.throw(_("Table {0} belongs to a different outlet.").format(self.dining_table))

		if cint(table.seating_capacity) < cint(self.party_size):
			frappe.throw(
				_("Table {0} seats {1}, which is fewer than the party of {2}.").format(
					self.dining_table, table.seating_capacity, self.party_size
				)
			)

	def validate_no_double_booking(self):
		"""EC-08: the availability engine must prevent overbooking.

		A manager may override, but the override is written into the document's
		timeline so the decision is auditable.
		"""
		if not self.dining_table or self.status in CLOSED_STATUSES:
			return

		clash = get_conflicting_reservation(
			self.dining_table, self.reservation_datetime, self.end_datetime, exclude=self.name
		)
		if not clash:
			return

		if "RMS Manager" in frappe.get_roles() or "System Manager" in frappe.get_roles():
			self.flags.overbooking_override = clash
			return

		frappe.throw(
			_("Table {0} is already booked by {1} from {2}. An RMS Manager can override this.").format(
				self.dining_table, clash.guest_name, clash.reservation_datetime
			),
			title=_("Double Booking"),
		)

	def sync_table_status(self):
		"""Reflect the booking on the floor plan without stomping a live order."""
		if self.flags.overbooking_override:
			self.add_comment(
				"Info",
				_("Overbooked against {0} ({1}) by {2}.").format(
					self.flags.overbooking_override.name,
					self.flags.overbooking_override.guest_name,
					frappe.session.user,
				),
			)
			self.flags.overbooking_override = None

		if not self.dining_table:
			return

		current = frappe.db.get_value(
			"RMS Dining Table", self.dining_table, ["status", "current_active_order"], as_dict=True
		)
		if current.current_active_order:
			# Someone is eating there; the reservation is for later.
			return

		if self.status == "Confirmed" and current.status == "Available":
			frappe.db.set_value("RMS Dining Table", self.dining_table, "status", "Reserved")
		elif self.status in CLOSED_STATUSES and current.status == "Reserved":
			frappe.db.set_value("RMS Dining Table", self.dining_table, "status", "Available")

	# --------------------------------------------------------------- actions ---

	def mark_seated(self, order=None):
		if self.status not in ("Confirmed", "Draft"):
			frappe.throw(_("Only a confirmed reservation can be seated."))

		self.status = "Seated"
		self.seated_at = now_datetime()
		if order:
			self.rms_order = order
		self.save()
		return self

	def mark_no_show(self, reason=None):
		self.status = "No Show"
		if reason:
			self.cancellation_reason = reason
		self.save()

		frappe.publish_realtime(  # nosemgrep - site-wide on purpose; each screen refetches its own outlet
			event="rms_reservation_no_show",
			message={"reservation": self.name, "outlet": self.outlet, "table": self.dining_table},
			after_commit=True,
		)
		return self


def get_conflicting_reservation(table, start, end, exclude=None):
	"""Return the first reservation whose window overlaps ``[start, end)``.

	Two intervals overlap when each starts before the other ends — cheaper and more
	correct than enumerating slots.
	"""
	filters = {
		"dining_table": table,
		"status": ("in", BLOCKING_STATUSES),
		"reservation_datetime": ("<", end),
		"end_datetime": (">", start),
	}
	if exclude:
		filters["name"] = ("!=", exclude)

	rows = frappe.get_all(
		"RMS Reservation",
		filters=filters,
		fields=["name", "guest_name", "reservation_datetime", "end_datetime", "party_size"],
		limit=1,
	)
	return rows[0] if rows else None


def release_no_shows():
	"""Scheduled hourly: free tables whose guests never arrived (EC-07)."""
	now = now_datetime()
	released = []

	for res in frappe.get_all(
		"RMS Reservation",
		filters={"status": "Confirmed"},
		fields=["name", "reservation_datetime", "grace_period_minutes"],
	):
		deadline = add_to_date(get_datetime(res.reservation_datetime), minutes=cint(res.grace_period_minutes))
		if now <= deadline:
			continue

		doc = frappe.get_doc("RMS Reservation", res.name)
		doc.flags.ignore_permissions = True
		doc.mark_no_show(reason=_("Auto-released: guest did not arrive within the grace period."))
		released.append(res.name)

	if released:
		frappe.db.commit()  # nosemgrep - scheduled hourly job; nothing downstream will commit for it

	return released
