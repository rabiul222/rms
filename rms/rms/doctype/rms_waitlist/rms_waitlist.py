# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

import frappe
from frappe import _
from frappe.model.document import Document
from frappe.utils import cint, now_datetime

OPEN_STATUSES = ("Waiting", "Notified")


class RMSWaitlist(Document):
	def validate(self):
		if not self.joined_at:
			self.joined_at = now_datetime()

		if cint(self.party_size) < 1:
			frappe.throw(_("Party size must be at least 1."))

	def on_update(self):
		frappe.publish_realtime(  # nosemgrep - site-wide on purpose; each screen refetches its own outlet
			event="rms_waitlist_changed",
			message={"entry": self.name, "outlet": self.outlet, "status": self.status},
			after_commit=True,
		)

	def notify_guest(self):
		"""Mark the guest as called. The actual SMS is INT-04 and not wired yet."""
		if self.status != "Waiting":
			frappe.throw(_("Only a waiting guest can be notified."))

		self.status = "Notified"
		self.notified_at = now_datetime()
		self.save()

		frappe.publish_realtime(  # nosemgrep - site-wide on purpose; each screen refetches its own outlet
			event="rms_waitlist_notified",
			message={
				"entry": self.name,
				"outlet": self.outlet,
				"guest_name": self.guest_name,
				"contact_mobile": self.contact_mobile,
			},
			after_commit=True,
		)
		return self

	def mark_seated(self, table=None, order=None):
		if self.status not in OPEN_STATUSES:
			frappe.throw(_("Only a waiting or notified guest can be seated."))

		self.status = "Seated"
		self.seated_at = now_datetime()
		if table:
			self.dining_table = table
		if order:
			self.rms_order = order
		self.save()
		return self


def get_queue_position(entry):
	"""1-based position among still-open entries for the same outlet, oldest first."""
	doc = frappe.db.get_value("RMS Waitlist", entry, ["outlet", "joined_at", "status"], as_dict=True)
	if not doc or doc.status not in OPEN_STATUSES:
		return None

	ahead = frappe.db.count(
		"RMS Waitlist",
		{
			"outlet": doc.outlet,
			"status": ("in", OPEN_STATUSES),
			"joined_at": ("<", doc.joined_at),
		},
	)
	return ahead + 1
