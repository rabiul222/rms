# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

import frappe
from frappe import _
from frappe.model.document import Document
from frappe.utils import flt


class RMSRestaurantOutlet(Document):
	#: Modelled on Odoo's `pos.config.self_ordering_mode` (`nothing` / `consultation` /
	#: `mobile`). The fourth value is ours: Odoo gates an unattended order with
	#: `pay_after: each` — the guest pays on their phone before it is accepted — and this
	#: app deliberately exposes no payment on the unauthenticated path, so staff approval
	#: fills that slot instead. See docs/OPERATIONS.md.
	QR_ORDERING_MODES = (
		"Disabled",
		"Menu Only",
		"Menu + Ordering",
		"Menu + Ordering (Staff Approval)",
	)

	def validate(self):
		self.validate_warehouse_company()
		self.validate_service_charge()
		self.validate_qr_ordering()

	def validate_warehouse_company(self):
		warehouse_company = frappe.db.get_value("Warehouse", self.warehouse, "company")
		if warehouse_company != self.company:
			frappe.throw(
				_("Warehouse {0} belongs to company {1}, not {2}.").format(
					self.warehouse, warehouse_company, self.company
				)
			)

	def validate_service_charge(self):
		if not self.apply_service_charge:
			self.service_charge_percentage = 0
			return

		if not 0 < flt(self.service_charge_percentage) <= 100:
			frappe.throw(_("Service Charge % must be between 0 and 100."))

	def validate_qr_ordering(self):
		"""Keep the QR mode defined, and refuse a restriction that hides the whole menu.

		The mode is defaulted here rather than only in the DocType because an outlet that
		predates the field — or arrives through a fixture that omits it — would otherwise
		read as an empty string, and `rms.api.guest` would have to guess what an unset mode
		means on a screen strangers can reach.

		Odoo's equivalent pair (`limit_categories` + `iface_available_categ_ids`) simply
		shows nothing when the flag is on and the list is empty. On a table card that is a
		support call rather than a configuration, so the save is refused instead.
		"""
		if self.qr_self_order_mode not in self.QR_ORDERING_MODES:
			self.qr_self_order_mode = "Menu + Ordering (Staff Approval)"

		if self.qr_limit_categories and not self.qr_item_groups:
			frappe.throw(_("Add at least one Item Group, or turn Restrict Categories off."))
