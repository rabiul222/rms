# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

import frappe
from frappe import _
from frappe.model.document import Document

from rms.printing.escpos import has_codepage


class RMSPrinter(Document):
	def validate(self):
		self.validate_codepage()
		self.validate_station()
		self.validate_no_rival_printer()

	def validate_codepage(self):
		"""Reject an unknown codec now rather than at the till.

		A bad codepage does not surface until someone tries to print, which is always
		mid-service with a queue waiting.
		"""
		codepage = self.codepage or "cp1252"

		try:
			"probe".encode(codepage)
		except LookupError:
			frappe.throw(_("{0} is not a codec Python knows. Try cp1252 or cp437.").format(codepage))

		if not has_codepage(codepage):
			# Python can encode plenty of codecs ESC/POS has no page for — cp932, utf-8,
			# big5. Accepting one produces bytes the head then reads as WPC1252, so the
			# receipt is mojibake with nothing in any log.
			frappe.throw(
				_(
					"{0} is a Python codec but not one a thermal head can be told to use, "
					"so its bytes would print as the wrong characters. Use cp1252 (Western "
					"European), cp437, cp850, cp1251 (Cyrillic) or cp1256 (Arabic)."
				).format(codepage)
			)

	def validate_no_rival_printer(self):
		"""One active printer per role, because routing resolves exactly one.

		``get_printer`` looks up by outlet + purpose (+ station), so a second active
		printer for the same role does not print a second copy — one of the two is chosen
		arbitrarily and the other never prints again. That is invisible until a cook is
		missing chits, so it is rejected here instead.
		"""
		if not self.is_active:
			return

		filters = {
			"outlet": self.outlet,
			"purpose": self.purpose,
			"is_active": 1,
			"name": ("!=", self.name),
		}
		if self.purpose == "Kitchen":
			filters["kds_station"] = self.kds_station

		rival = frappe.db.get_value("RMS Printer", filters, "name")
		if not rival:
			return

		frappe.throw(
			_(
				"{0} is already the active {1} printer here. RMS routes to one printer per "
				"role, so a second would simply never be used — deactivate {0} first."
			).format(rival, _(self.purpose).lower())
		)

	def validate_station(self):
		if self.purpose != "Kitchen":
			self.kds_station = None
			return

		if not self.kds_station:
			frappe.throw(_("A kitchen printer needs the KDS Station whose chits it prints."))

		station_outlet = frappe.db.get_value("RMS KDS Station", self.kds_station, "outlet")
		if station_outlet != self.outlet:
			frappe.throw(
				_("Station {0} belongs to outlet {1}, not {2}.").format(
					self.kds_station, station_outlet, self.outlet
				)
			)
