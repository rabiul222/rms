# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

import frappe
from frappe.model.document import Document
from frappe.utils import now_datetime

#: Ticket status -> the timestamp field stamped on first entry into that status.
STATUS_TIMESTAMPS = {
	"Preparing": "started_at",
	"Ready": "ready_at",
	"Bumped": "bumped_at",
}

#: KDS ticket status -> the status pushed down onto the originating order item.
ITEM_STATUS_MAP = {
	"Queued": "Queued",
	"Preparing": "Preparing",
	"Ready": "Ready",
	"Bumped": "Served",
}


class RMSKDSTicket(Document):
	def validate(self):
		self.stamp_status_time()

	def on_update(self):
		self.sync_order_item_status()
		self.publish()

	def stamp_status_time(self):
		field = STATUS_TIMESTAMPS.get(self.status)
		if field and not self.get(field):
			self.set(field, now_datetime())

	def sync_order_item_status(self):
		"""Mirror ticket status onto the RMS Order Item rows this ticket covers."""
		item_status = ITEM_STATUS_MAP.get(self.status)
		if not item_status:
			return

		rows = [item.order_item_row for item in self.items if item.order_item_row]
		if not rows:
			return

		frappe.db.set_value(
			"RMS Order Item",
			{"name": ("in", rows)},
			"kds_status",
			item_status,
			update_modified=False,
		)

	def publish(self):
		frappe.publish_realtime(  # nosemgrep - site-wide on purpose; each screen refetches its own outlet
			event="rms_kds_ticket_updated",
			message={
				"ticket": self.name,
				"order": self.order,
				"station": self.station,
				"outlet": self.outlet,
				"table": self.dining_table,
				"status": self.status,
			},
			after_commit=True,
		)
