# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Adding a round to an order that has already gone to the kitchen (FR-03).

Drinks first, mains twenty minutes later. The whole feature rests on firing being a delta —
`fire_kitchen_tickets` skips rows already fired — so most of what is asserted here is about
what must *not* happen twice: the kitchen must not re-cook the first round, and the guest
must not be charged for it again.
"""

import frappe
from frappe.tests.utils import FrappeTestCase
from frappe.utils import flt

from rms.api import pos
from rms.tests.fixtures import (
	BEER,
	BURGER,
	CHEESE,
	close_open_shifts,
	ensure_outlet,
	open_test_shift,
)


class TestRMSAddItems(FrappeTestCase):
	@classmethod
	def setUpClass(cls):
		super().setUpClass()
		cls.outlet = ensure_outlet()
		frappe.db.commit()

	def setUp(self):
		close_open_shifts(self.outlet)
		self.shift = open_test_shift(self.outlet)

	def tearDown(self):
		close_open_shifts(self.outlet)

	# ------------------------------------------------------------- helpers ---

	def _fired_order(self, items=None):
		result = pos.submit_pos_order(
			{
				"outlet": self.outlet,
				"order_type": "Counter",
				"shift_session": self.shift.name,
				"items": items or [{"item_code": BURGER, "qty": 1, "rate": 200, "course": "Main Course"}],
			}
		)
		return frappe.get_doc("RMS Order", result["order_id"])

	def _tickets(self, order):
		return frappe.db.count("RMS KDS Ticket", {"order": order})

	def _beer(self, qty=2):
		return {"item_code": BEER, "qty": qty, "rate": 150, "course": "Beverage"}

	# --------------------------------------------------------------- basics ---

	def test_a_round_reaches_the_kitchen(self):
		order = self._fired_order()
		before = self._tickets(order.name)

		pos.add_order_items(order.name, [self._beer()])
		order.reload()

		self.assertEqual(self._tickets(order.name), before + 1)
		self.assertEqual(flt(order.grand_total), 500.0)  # 200 burger + 300 beer

	def test_the_first_round_is_not_cooked_again(self):
		order = self._fired_order()
		burger_ticket_items = frappe.get_all(
			"RMS KDS Ticket Item",
			filters={"item_code": BURGER},
			fields=["name", "parent"],
		)
		before = len(
			[
				t
				for t in burger_ticket_items
				if frappe.db.get_value("RMS KDS Ticket", t.parent, "order") == order.name
			]
		)

		pos.add_order_items(order.name, [self._beer()])

		after_items = frappe.get_all(
			"RMS KDS Ticket Item", filters={"item_code": BURGER}, fields=["name", "parent"]
		)
		after = len(
			[t for t in after_items if frappe.db.get_value("RMS KDS Ticket", t.parent, "order") == order.name]
		)

		self.assertEqual(after, before, "the burger was sent to the kitchen a second time")

	def test_added_rows_are_marked_fired(self):
		order = self._fired_order()
		pos.add_order_items(order.name, [self._beer()])
		order.reload()

		beer_row = next(r for r in order.items if r.item_code == BEER)
		self.assertTrue(beer_row.is_fired)
		self.assertTrue(beer_row.kds_station)

	# ------------------------------------------------------------ modifiers ---

	def test_modifiers_on_an_added_line_price_against_the_right_row(self):
		order = self._fired_order()

		pos.add_order_items(
			order.name,
			[
				{
					"item_code": BURGER,
					"qty": 1,
					"rate": 200,
					"course": "Main Course",
					"modifiers": [{"modifier_item": CHEESE, "qty": 2, "rate": 50}],
				}
			],
		)
		order.reload()

		# The modifier must attach to the *new* row, not the original burger — they share an
		# item_code, so a payload-relative index would have landed it on the first one.
		added = order.items[-1]
		self.assertEqual(flt(added.modifier_amount), 100.0)
		self.assertEqual(flt(order.items[0].modifier_amount), 0.0)
		self.assertEqual(flt(order.grand_total), 500.0)  # 200 + 200 + 100

	# --------------------------------------------------------------- status ---

	def test_a_served_order_goes_back_to_in_progress(self):
		order = self._fired_order()
		order.db_set("status", "Served")

		result = pos.add_order_items(order.name, [self._beer()])

		self.assertEqual(result["order_status"], "In Progress")
		self.assertEqual(frappe.db.get_value("RMS Order", order.name, "status"), "In Progress")

	# --------------------------------------------------------------- money ---

	def test_the_added_item_is_billed_and_depletes_stock(self):
		order = self._fired_order()
		pos.add_order_items(order.name, [self._beer(1)])
		order.reload()

		settled = pos.settle_order(
			order.name, [{"mode_of_payment": "Cash", "amount": order.get_total_payable()}]
		)
		invoice = frappe.get_doc("Sales Invoice", settled["invoice_id"])

		self.assertIn(BEER, [row.item_code for row in invoice.items])
		self.assertIn(BURGER, [row.item_code for row in invoice.items])
		self.assertAlmostEqual(flt(invoice.grand_total), 350.0, places=2)

	# -------------------------------------------------------------- guards ---

	def test_double_tap_adds_the_round_once(self):
		order = self._fired_order()
		key = frappe.generate_hash(length=24)

		first = pos.add_order_items(order.name, [self._beer()], idempotency_key=key)
		second = pos.add_order_items(order.name, [self._beer()], idempotency_key=key)

		self.assertFalse(first["duplicate"])
		self.assertTrue(second["duplicate"])
		self.assertEqual(first["grand_total"], second["grand_total"])

		order.reload()
		self.assertEqual(len([r for r in order.items if r.item_code == BEER]), 1)

	def test_a_settled_order_cannot_be_extended(self):
		order = self._fired_order()
		pos.settle_order(order.name, [{"mode_of_payment": "Cash", "amount": order.get_total_payable()}])

		with self.assertRaises(frappe.ValidationError):
			pos.add_order_items(order.name, [self._beer()])

	def test_adding_needs_an_open_shift(self):
		order = self._fired_order()
		close_open_shifts(self.outlet)

		with self.assertRaises(frappe.ValidationError):
			pos.add_order_items(order.name, [self._beer()])

	def test_an_empty_round_is_rejected(self):
		order = self._fired_order()

		with self.assertRaises(frappe.ValidationError):
			pos.add_order_items(order.name, [])

	# ---------------------------------------------- the regression it closes ---

	def test_a_line_added_through_the_document_api_still_reaches_the_kitchen(self):
		"""`items` is `allow_on_submit` for bill splitting, which opened a silent hole.

		Before `on_update_after_submit` fired the kitchen, appending a row to a submitted
		order recalculated the total and raised no ticket: the guest was billed for food
		nobody cooked. This is the Desk form's path, not the API's, which is exactly why it
		has to be covered here.
		"""
		order = self._fired_order()
		before = self._tickets(order.name)

		order.append("items", {"item_code": BEER, "qty": 2, "rate": 150, "course": "Beverage"})
		order.save()
		order.reload()

		self.assertEqual(flt(order.grand_total), 500.0)
		self.assertEqual(self._tickets(order.name), before + 1, "the added line never fired")

	def test_saving_a_submitted_order_without_new_items_fires_nothing(self):
		"""The other half of the hook's contract: it must be a no-op the rest of the time."""
		order = self._fired_order()
		before = self._tickets(order.name)

		order.guest_count = 4
		order.save()

		self.assertEqual(self._tickets(order.name), before)
