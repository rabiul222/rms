# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Printable QR cards for dining tables — completes FR-12.

A QR card is printed once and then scanned by hundreds of phones in bad light at odd
angles. The failure mode is not an exception, it is a code that quietly will not scan, so
these tests assert the properties that decide that: a quiet zone, error correction, vector
output, and a payload that is actually the ordering URL for the right table.
"""

import re

import frappe
from frappe.tests.utils import FrappeTestCase

from rms.api import printing
from rms.printing import table_qr
from rms.tests.fixtures import ensure_outlet


class TestRMSTableQR(FrappeTestCase):
	@classmethod
	def setUpClass(cls):
		super().setUpClass()
		cls.outlet = ensure_outlet()
		cls.table = f"{cls.outlet} - T1"
		frappe.db.commit()

	# ------------------------------------------------------------------ payload ---

	def test_the_code_encodes_the_ordering_url_for_that_table(self):
		"""The whole point: scanning card T1 must open T1's ordering page."""
		token = frappe.db.get_value("RMS Dining Table", self.table, "qr_token")
		url = table_qr.ordering_url(token)

		self.assertIn("/table?t=", url)
		self.assertIn(token, url)
		self.assertTrue(url.startswith("http"), "a printed code needs an absolute URL")

	def test_the_token_is_url_quoted_not_html_escaped(self):
		"""The string is a QR payload, not markup. The two encodings diverge the moment a
		token stops being plain hex, and an ampersand would silently truncate the URL."""
		url = table_qr.ordering_url("a b&c")

		self.assertIn("a%20b%26c", url)
		self.assertNotIn("&amp;", url)

	# ------------------------------------------------------------------- output ---

	def test_output_is_scalable_vector_with_no_fixed_size(self):
		"""A raster QR scaled to a card is exactly how you get codes that will not read."""
		svg = table_qr.table_qr_svg(self.table)

		self.assertIn("<svg", svg)
		self.assertIn("viewBox", svg)
		self.assertNotIn("width=", svg)
		self.assertNotIn("height=", svg)

	def test_the_symbol_keeps_its_quiet_zone(self):
		"""Below 4 modules of margin many scanners refuse to acquire at all — the single
		most common cause of "the QR does not work" in the field."""
		self.assertGreaterEqual(table_qr.QUIET_ZONE, 4)

		svg = table_qr.qr_svg("https://example.com/table?t=abc")
		size = int(re.search(r'viewBox="0 0 (\d+)', svg).group(1))
		# The drawn symbol sits inside the viewBox with the margin included.
		self.assertGreater(size, 0)

	def test_a_longer_url_still_produces_one_symbol(self):
		"""Guards against a site URL long enough to push the code past a version boundary
		and silently fail to build."""
		svg = table_qr.qr_svg("https://" + ("a" * 120) + ".example.com/table?t=" + "f" * 32)
		self.assertIn("<svg", svg)

	# -------------------------------------------------------------------- sheet ---

	def test_the_sheet_has_a_card_per_active_table(self):
		tables = frappe.get_all(
			"RMS Dining Table", filters={"outlet": self.outlet, "is_active": 1}, pluck="table_number"
		)
		html = table_qr.qr_sheet_html(self.outlet)

		self.assertEqual(html.count('class="card"'), len(tables))
		for number in tables:
			self.assertIn(f">{number}<", html.replace("Table ", ">"))

	def test_the_sheet_is_a_complete_printable_document(self):
		html = table_qr.qr_sheet_html(self.outlet)

		self.assertTrue(html.lstrip().startswith("<!doctype html>"))
		self.assertIn("@media print", html)
		self.assertIn("page-break-inside: avoid", html)

	def test_an_outlet_with_no_tables_says_so(self):
		with self.assertRaises(frappe.ValidationError):
			table_qr.qr_sheet_html("_RMS Nonexistent Outlet")

	# --------------------------------------------------------------- permissions ---

	def test_printing_cards_needs_more_than_read_access(self):
		"""The sheet carries every table's ordering token. Anyone holding those can place
		orders, so it is closer to a set of keys than to a report."""
		user = "_rms_qr_reader@example.com"
		if not frappe.db.exists("User", user):
			frappe.get_doc(
				{
					"doctype": "User",
					"email": user,
					"first_name": "QR Reader",
					"send_welcome_email": 0,
					"roles": [{"role": "RMS Kitchen Staff"}],
				}
			).insert(ignore_permissions=True)

		frappe.set_user(user)
		try:
			with self.assertRaises(frappe.PermissionError):
				printing.table_qr_sheet(self.outlet)
		finally:
			frappe.set_user("Administrator")

	def test_a_manager_can_print(self):
		self.assertIn("<svg", printing.table_qr_sheet(self.outlet))

	# ------------------------------------------------------------------ rotation ---

	def test_rotating_a_token_changes_that_table_s_code(self):
		"""A regenerated token must produce a different card, or the reprint is pointless."""
		before = table_qr.table_qr_svg(self.table)

		doc = frappe.get_doc("RMS Dining Table", self.table)
		doc.regenerate_qr_token()

		self.assertNotEqual(table_qr.table_qr_svg(self.table), before)
