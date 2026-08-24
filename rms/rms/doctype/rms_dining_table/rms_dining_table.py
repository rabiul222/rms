# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

import frappe
from frappe import _
from frappe.model.document import Document

#: A table carrying a live order may not be marked free behind the order's back.
OCCUPIED_STATES = ("Occupied", "Billed")


class RMSDiningTable(Document):
	def validate(self):
		self.set_qr_token()
		self.validate_active_order_consistency()

	def set_qr_token(self):
		"""Mint the secret embedded in this table's QR code.

		32 hex characters from ``frappe.generate_hash``, which is
		``secrets.token_hex`` — guessing one is not feasible, which matters because the
		token alone authorises ordering to this table. Generated once and never rotated
		automatically: the codes are printed on physical table cards, so silently changing
		one would take a table out of service with no warning.
		"""
		if not self.qr_token:
			self.qr_token = frappe.generate_hash(length=32)

	@frappe.whitelist()
	def regenerate_qr_token(self):
		"""Invalidate the printed code — for a photographed QR or a lost menu card."""
		self.check_permission("write")
		self.qr_token = frappe.generate_hash(length=32)
		self.save()
		return self.qr_token

	def validate_active_order_consistency(self):
		if self.status in OCCUPIED_STATES and not self.current_active_order:
			frappe.throw(
				_("Table {0} cannot be {1} without an active order.").format(self.table_number, self.status)
			)

		if self.status == "Available" and self.current_active_order:
			frappe.throw(
				_(
					"Table {0} still holds active order {1}. Settle or cancel that order "
					"before marking the table Available."
				).format(self.table_number, self.current_active_order)
			)

	def on_update(self):
		frappe.publish_realtime(  # nosemgrep - site-wide on purpose; each screen refetches its own outlet
			event="rms_table_status_changed",
			message={
				"table": self.name,
				"outlet": self.outlet,
				"floor_area": self.floor_area,
				"status": self.status,
				"current_active_order": self.current_active_order,
			},
			after_commit=True,
		)
