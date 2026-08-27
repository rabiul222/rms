# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""QR table ordering — FR-12.

These endpoints are the only ones in the app that run as **Guest**, so the tests are
weighted toward abuse rather than toward the happy path. Each one below corresponds to
something an unauthenticated caller can actually try, given nothing but a table's QR code.

The single most important property: **no number the client sends about money is ever
read.** ``rms.api.pos.build_order`` honours a client ``rate`` on purpose — a manager
overriding a price at the till is a real workflow — and that same behaviour reachable from
the open internet sells a steak for 1.
"""

import frappe
from frappe.tests.utils import FrappeTestCase
from frappe.utils import flt

from rms.api import guest
from rms.tests.fixtures import (
	BEER,
	BURGER,
	CHEESE,
	close_open_shifts,
	ensure_outlet,
	open_test_shift,
	set_qr_config,
)


class TestRMSGuestOrdering(FrappeTestCase):
	@classmethod
	def setUpClass(cls):
		super().setUpClass()
		cls.outlet = ensure_outlet()
		cls.table = f"{cls.outlet} - T1"
		frappe.db.commit()

	def setUp(self):
		# Stated, not inherited. `ensure_outlet` is get-or-create, so on a site whose outlet
		# predates the QR fields these would otherwise be whatever migrate left behind.
		set_qr_config(self.outlet)
		close_open_shifts(self.outlet)
		self.shift = open_test_shift(self.outlet)
		frappe.db.set_value(
			"RMS Dining Table",
			self.table,
			{"status": "Available", "current_active_order": None, "occupied_since": None},
		)
		self.token = frappe.db.get_value("RMS Dining Table", self.table, "qr_token")

	def tearDown(self):
		close_open_shifts(self.outlet)

	# ------------------------------------------------------------- happy path ---

	def test_a_scan_returns_the_menu_and_the_table(self):
		menu = guest.get_menu(self.token)

		self.assertEqual(menu["table_number"], "T1")
		self.assertTrue(menu["accepting_orders"])
		self.assertTrue(any(i["item_code"] == BURGER for i in menu["items"]))

	def test_scanning_leaks_nothing_about_the_rest_of_the_restaurant(self):
		"""A guest holding one token must not learn the company, accounts or other tables."""
		menu = guest.get_menu(self.token)

		self.assertNotIn("company", menu)
		self.assertNotIn("warehouse", menu)
		self.assertNotIn("tables", menu)
		self.assertNotIn("qr_token", frappe.as_json(menu))

	def test_a_guest_order_waits_for_staff(self):
		"""The default mode: a scanned order reaches nobody's hands until it is accepted.

		This is the deliberate divergence from Odoo, which sends a self-order straight to
		the preparation display. Odoo can afford that because it gates the same risk with
		``pay_after: each`` — the guest settles on their phone first — and this app exposes
		no payment on the unauthenticated path.
		"""
		result = guest.place_order(self.token, [{"item_code": BURGER, "qty": 2}])

		order = frappe.get_doc("RMS Order", result["order_id"])
		self.assertEqual(order.docstatus, 0)
		self.assertEqual(order.status, "Draft")
		self.assertEqual(order.dining_table, self.table)
		self.assertEqual(order.order_source, "QR")
		self.assertTrue(result["pending_approval"])

		self.assertFalse(
			frappe.get_all("RMS KDS Ticket", filters={"order": order.name}),
			"a QR order fired the kitchen before anyone approved it",
		)
		self.assertFalse(
			frappe.db.get_value("RMS Dining Table", self.table, "current_active_order"),
			"a QR order took the table before anyone approved it",
		)

	def test_menu_plus_ordering_mode_fires_immediately(self):
		"""Odoo's own behaviour, kept as an opt-in for a site that wants it."""
		set_qr_config(self.outlet, mode="Menu + Ordering")

		result = guest.place_order(self.token, [{"item_code": BURGER, "qty": 2}])

		order = frappe.get_doc("RMS Order", result["order_id"])
		self.assertEqual(order.docstatus, 1)
		self.assertEqual(order.order_source, "QR")
		self.assertFalse(result["pending_approval"])
		self.assertTrue(
			frappe.get_all("RMS KDS Ticket", filters={"order": order.name}),
			"a guest order produced no kitchen ticket",
		)

	def test_the_total_the_guest_is_shown_includes_service_charge(self):
		"""The basket can only add up lines; the confirmation must quote the real bill."""
		outlet = frappe.get_doc("RMS Restaurant Outlet", self.outlet)
		outlet.apply_service_charge = 1
		outlet.service_charge_percentage = 10
		outlet.flags.ignore_permissions = True
		outlet.save()
		self.addCleanup(self._clear_service_charge)

		menu = guest.get_menu(self.token)
		self.assertTrue(menu["apply_service_charge"])
		self.assertEqual(flt(menu["service_charge_percentage"]), 10.0)

		rate = next(i["rate"] for i in menu["items"] if i["item_code"] == BURGER)
		result = guest.place_order(self.token, [{"item_code": BURGER, "qty": 2}])

		self.assertGreater(
			flt(result["grand_total"]),
			rate * 2,
			"the guest was quoted the line subtotal, not the bill they will be handed",
		)

	def _clear_service_charge(self):
		outlet = frappe.get_doc("RMS Restaurant Outlet", self.outlet)
		outlet.apply_service_charge = 0
		outlet.flags.ignore_permissions = True
		outlet.save()

	# ------------------------------------------------------- price tampering ---

	def test_a_client_supplied_rate_is_ignored(self):
		"""The headline attack: order a burger for 1 by sending your own price."""
		menu_rate = next(i["rate"] for i in guest.get_menu(self.token)["items"] if i["item_code"] == BURGER)

		result = guest.place_order(self.token, [{"item_code": BURGER, "qty": 1, "rate": 1}])
		order = frappe.get_doc("RMS Order", result["order_id"])

		self.assertAlmostEqual(flt(order.items[0].rate), flt(menu_rate))
		self.assertNotEqual(flt(order.items[0].rate), 1.0)

	def test_a_client_supplied_modifier_rate_is_ignored(self):
		"""Modifiers are the softer target: RMS Order has no server-side fallback for a
		modifier rate at all, so the guest layer must resolve it."""
		menu = {i["item_code"]: i["rate"] for i in guest.get_menu(self.token)["items"]}

		result = guest.place_order(
			self.token,
			[{"item_code": BURGER, "qty": 1, "modifiers": [{"modifier_item": CHEESE, "qty": 1, "rate": 0}]}],
		)
		order = frappe.get_doc("RMS Order", result["order_id"])

		self.assertAlmostEqual(flt(order.item_modifiers[0].rate), flt(menu[CHEESE]))
		self.assertGreater(flt(order.item_modifiers[0].rate), 0)

	def test_a_negative_quantity_is_rejected(self):
		"""Otherwise a negative line is a discount the guest wrote themselves."""
		with self.assertRaises(frappe.ValidationError):
			guest.place_order(self.token, [{"item_code": BURGER, "qty": -5}])

	# ------------------------------------------------------------ menu limits ---

	def test_an_item_that_is_not_on_the_menu_is_rejected(self):
		"""Without a whitelist, item_code is a free choice over every Item on the site —
		raw ingredients, assets, anything."""
		raw = frappe.db.get_value("Item", {"is_sales_item": 0}, "name")
		if not raw:
			self.skipTest("no non-sales Item on this site to try")

		with self.assertRaises(frappe.ValidationError):
			guest.place_order(self.token, [{"item_code": raw, "qty": 1}])

	def test_an_off_menu_modifier_is_rejected(self):
		with self.assertRaises(frappe.ValidationError):
			guest.place_order(
				self.token,
				[{"item_code": BURGER, "qty": 1, "modifiers": [{"modifier_item": "_RMS Nope", "qty": 1}]}],
			)

	def test_an_absurd_line_count_is_rejected(self):
		lines = [{"item_code": BURGER, "qty": 1} for _ in range(guest.MAX_LINES + 1)]
		with self.assertRaises(frappe.ValidationError):
			guest.place_order(self.token, lines)

	def test_an_absurd_quantity_is_rejected(self):
		with self.assertRaises(frappe.ValidationError):
			guest.place_order(self.token, [{"item_code": BEER, "qty": guest.MAX_QTY_PER_LINE + 1}])

	def test_an_empty_order_is_rejected(self):
		with self.assertRaises(frappe.ValidationError):
			guest.place_order(self.token, [])

	# ----------------------------------------------------------------- tokens ---

	def test_a_bad_token_is_refused(self):
		with self.assertRaises(frappe.PermissionError):
			guest.get_menu("not-a-real-token")

	def test_a_missing_token_is_refused(self):
		for bad in (None, "", 12345):
			with self.assertRaises(frappe.PermissionError):
				guest.get_menu(bad)

	def test_regenerating_a_token_invalidates_the_printed_code(self):
		"""For a photographed QR or a lost menu card."""
		table = frappe.get_doc("RMS Dining Table", self.table)
		old = table.qr_token
		new = table.regenerate_qr_token()

		self.assertNotEqual(old, new)
		with self.assertRaises(frappe.PermissionError):
			guest.get_menu(old)

		self.assertEqual(guest.get_menu(new)["table_number"], "T1")

	def test_an_order_can_only_be_read_through_its_own_table_token(self):
		"""A valid token must not become a way to read the whole order book by name."""
		result = guest.place_order(self.token, [{"item_code": BEER, "qty": 1}])

		other = frappe.db.get_value(
			"RMS Dining Table", {"outlet": self.outlet, "name": ("!=", self.table)}, "qr_token"
		)
		if not other:
			self.skipTest("outlet has only one table")

		with self.assertRaises(frappe.PermissionError):
			guest.get_order_status(other, result["order_id"])

		self.assertEqual(
			guest.get_order_status(self.token, result["order_id"])["order_id"], result["order_id"]
		)

	# ------------------------------------------------------------ trading hours ---

	def test_no_open_shift_means_no_orders(self):
		"""A QR order is revenue that must reconcile against a drawer at close, so it
		cannot exist outside a till session."""
		close_open_shifts(self.outlet)

		self.assertFalse(guest.get_menu(self.token)["accepting_orders"])
		with self.assertRaises(frappe.ValidationError):
			guest.place_order(self.token, [{"item_code": BURGER, "qty": 1}])

	# ----------------------------------------------------------- idempotency ---

	def test_a_retried_submit_does_not_double_the_kitchen_order(self):
		key = f"guest-{frappe.generate_hash(length=8)}"
		payload = [{"item_code": BURGER, "qty": 1}]

		first = guest.place_order(self.token, payload, idempotency_key=key)
		second = guest.place_order(self.token, payload, idempotency_key=key)

		self.assertEqual(first["order_id"], second["order_id"])
		self.assertTrue(second["duplicate"])
		self.assertEqual(frappe.db.count("RMS Order", {"idempotency_key": key}), 1)
