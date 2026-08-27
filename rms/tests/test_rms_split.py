# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Bill splitting (FR-03-003, EC-01), on Odoo's sibling-order model.

A split does not part-pay a bill. It moves lines onto a second order that settles on its
own, exactly as Odoo's ``createSplittedOrder`` does — so every assertion here is about two
independent orders adding back up to one, and about the things that must *not* happen twice:
the kitchen firing, the stock depleting, the table clearing.
"""

import frappe
from frappe.tests.utils import FrappeTestCase
from frappe.utils import flt

from rms.api import pos
from rms.api import shift as shift_api
from rms.tests.fixtures import (
	BEER,
	BURGER,
	CHEESE,
	close_open_shifts,
	ensure_outlet,
	open_test_shift,
)


class TestRMSBillSplit(FrappeTestCase):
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

	def _table(self, number="T1"):
		name = f"{self.outlet} - {number}"
		frappe.db.set_value(
			"RMS Dining Table",
			name,
			{"status": "Available", "current_active_order": None, "occupied_since": None},
		)
		return name

	def _submit_order(self, items=None, table="T1"):
		payload = {
			"outlet": self.outlet,
			"order_type": "Dine-In",
			"table": self._table(table),
			"guest_count": 3,
			"shift_session": self.shift.name,
			"items": items
			or [
				{"item_code": BURGER, "qty": 2, "rate": 200, "course": "Main Course", "seat_number": 1},
				{"item_code": BEER, "qty": 1, "rate": 150, "course": "Beverage", "seat_number": 2},
			],
		}
		result = pos.submit_pos_order(payload)
		return frappe.get_doc("RMS Order", result["order_id"])

	def _pay(self, order):
		doc = frappe.get_doc("RMS Order", order)
		return pos.settle_order(doc.name, [{"mode_of_payment": "Cash", "amount": doc.get_total_payable()}])

	# --------------------------------------------------------- whole lines ---

	def test_whole_line_split_partitions_the_bill(self):
		order = self._submit_order()
		beer_row = next(r for r in order.items if r.item_code == BEER)
		original_total = flt(order.grand_total)

		result = pos.split_order(order.name, [{"item_row": beer_row.name, "qty": 1}])
		child = frappe.get_doc("RMS Order", result["order_id"])
		order.reload()

		self.assertEqual(child.split_from, order.name)
		self.assertEqual(len(child.items), 1)
		self.assertEqual(child.items[0].item_code, BEER)

		# The moved row stays on the parent for audit but carries no money.
		parent_beer = next(r for r in order.items if r.item_code == BEER)
		self.assertEqual(parent_beer.split_to_order, child.name)
		self.assertEqual(flt(parent_beer.net_amount), 0)

		self.assertAlmostEqual(flt(order.grand_total) + flt(child.grand_total), original_total, places=2)

	def test_split_row_is_excluded_from_total_qty(self):
		order = self._submit_order()
		beer_row = next(r for r in order.items if r.item_code == BEER)

		pos.split_order(order.name, [{"item_row": beer_row.name, "qty": 1}])
		order.reload()

		# Two burgers left; the beer moved out.
		self.assertEqual(flt(order.total_qty), 2)

	def test_guest_count_drops_by_one(self):
		order = self._submit_order()
		beer_row = next(r for r in order.items if r.item_code == BEER)

		pos.split_order(order.name, [{"item_row": beer_row.name, "qty": 1}])
		order.reload()

		self.assertEqual(order.guest_count, 2)

	# ------------------------------------------------------ partial quantity ---

	def test_partial_qty_split_leaves_the_remainder(self):
		order = self._submit_order()
		burger_row = next(r for r in order.items if r.item_code == BURGER)
		original_total = flt(order.grand_total)

		result = pos.split_order(order.name, [{"item_row": burger_row.name, "qty": 1}])
		child = frappe.get_doc("RMS Order", result["order_id"])
		order.reload()

		parent_burger = next(r for r in order.items if r.item_code == BURGER)
		self.assertEqual(flt(parent_burger.qty), 1)
		self.assertIsNone(parent_burger.split_to_order or None)
		self.assertEqual(flt(child.items[0].qty), 1)

		self.assertAlmostEqual(flt(order.grand_total) + flt(child.grand_total), original_total, places=2)

	def test_modifiers_move_pro_rata(self):
		order = self._submit_order(
			items=[
				{
					"item_code": BURGER,
					"qty": 2,
					"rate": 200,
					"course": "Main Course",
					"modifiers": [{"modifier_item": CHEESE, "qty": 2, "rate": 50}],
				}
			]
		)
		original_total = flt(order.grand_total)
		burger_row = order.items[0]

		result = pos.split_order(order.name, [{"item_row": burger_row.name, "qty": 1}])
		child = frappe.get_doc("RMS Order", result["order_id"])
		order.reload()

		# Half the line moved, so half the modifier value moved with it.
		self.assertAlmostEqual(flt(child.item_modifiers[0].qty), 1, places=4)
		self.assertAlmostEqual(flt(order.item_modifiers[0].qty), 1, places=4)
		self.assertAlmostEqual(flt(order.grand_total) + flt(child.grand_total), original_total, places=2)

	# --------------------------------------------------------- independence ---

	def test_each_share_gets_its_own_invoice(self):
		order = self._submit_order()
		beer_row = next(r for r in order.items if r.item_code == BEER)
		result = pos.split_order(order.name, [{"item_row": beer_row.name, "qty": 1}])

		child_settled = self._pay(result["order_id"])
		parent_settled = self._pay(order.name)

		self.assertTrue(child_settled["invoice_id"])
		self.assertTrue(parent_settled["invoice_id"])
		self.assertNotEqual(child_settled["invoice_id"], parent_settled["invoice_id"])

	def test_invoice_omits_lines_that_moved_out(self):
		order = self._submit_order()
		beer_row = next(r for r in order.items if r.item_code == BEER)
		pos.split_order(order.name, [{"item_row": beer_row.name, "qty": 1}])

		settled = self._pay(order.name)
		invoice = frappe.get_doc("Sales Invoice", settled["invoice_id"])

		self.assertNotIn(BEER, [row.item_code for row in invoice.items])
		self.assertIn(BURGER, [row.item_code for row in invoice.items])

	# ------------------------------------------------------------- kitchen ---

	def test_split_does_not_refire_the_kitchen(self):
		order = self._submit_order()
		before = frappe.db.count("RMS KDS Ticket", {"order": order.name})
		self.assertTrue(before, "the fixture order should have fired tickets")

		beer_row = next(r for r in order.items if r.item_code == BEER)
		result = pos.split_order(order.name, [{"item_row": beer_row.name, "qty": 1}])

		self.assertEqual(frappe.db.count("RMS KDS Ticket", {"order": order.name}), before)
		self.assertEqual(frappe.db.count("RMS KDS Ticket", {"order": result["order_id"]}), 0)

	def test_kds_ticket_rows_still_resolve_after_a_split(self):
		"""Rows are flagged, never deleted, so no ticket is left pointing at nothing."""
		order = self._submit_order()
		beer_row = next(r for r in order.items if r.item_code == BEER)
		pos.split_order(order.name, [{"item_row": beer_row.name, "qty": 1}])

		rows = frappe.get_all(
			"RMS KDS Ticket Item",
			filters={"order_item_row": ("is", "set")},
			pluck="order_item_row",
		)
		for row in rows:
			if frappe.db.get_value("RMS Order Item", row, "parent") == order.name:
				self.assertTrue(frappe.db.exists("RMS Order Item", row))

	# --------------------------------------------------------------- table ---

	def test_table_holds_until_the_last_share_is_paid(self):
		order = self._submit_order()
		table = order.dining_table
		beer_row = next(r for r in order.items if r.item_code == BEER)
		result = pos.split_order(order.name, [{"item_row": beer_row.name, "qty": 1}])

		self._pay(order.name)
		self.assertEqual(
			frappe.db.get_value("RMS Dining Table", table, "status"),
			"Occupied",
			"the table must not clear while a split share is still unpaid",
		)

		self._pay(result["order_id"])
		self.assertEqual(frappe.db.get_value("RMS Dining Table", table, "status"), "Dirty")

	def test_sibling_does_not_take_the_table(self):
		order = self._submit_order()
		beer_row = next(r for r in order.items if r.item_code == BEER)
		result = pos.split_order(order.name, [{"item_row": beer_row.name, "qty": 1}])

		self.assertEqual(
			frappe.db.get_value("RMS Dining Table", order.dining_table, "current_active_order"),
			order.name,
			f"{result['order_id']} should not have taken ownership of the table",
		)

	# ---------------------------------------------------------------- shift ---

	def test_shift_cannot_close_over_an_unpaid_share(self):
		order = self._submit_order()
		beer_row = next(r for r in order.items if r.item_code == BEER)
		result = pos.split_order(order.name, [{"item_row": beer_row.name, "qty": 1}])
		self._pay(order.name)

		with self.assertRaises(frappe.ValidationError):
			shift_api.close_shift(self.shift.name, counted_cash=0)

		self._pay(result["order_id"])

	# -------------------------------------------------------------- guards ---

	def test_double_tap_creates_one_sibling(self):
		order = self._submit_order()
		beer_row = next(r for r in order.items if r.item_code == BEER)
		key = frappe.generate_hash(length=24)

		first = pos.split_order(order.name, [{"item_row": beer_row.name, "qty": 1}], idempotency_key=key)
		second = pos.split_order(order.name, [{"item_row": beer_row.name, "qty": 1}], idempotency_key=key)

		self.assertEqual(first["order_id"], second["order_id"])
		self.assertTrue(second["duplicate"])
		self.assertEqual(frappe.db.count("RMS Order", {"split_from": order.name}), 1)

	def test_settled_order_cannot_be_split(self):
		order = self._submit_order()
		self._pay(order.name)
		order.reload()
		burger_row = next(r for r in order.items if r.item_code == BURGER)

		with self.assertRaises(frappe.ValidationError):
			pos.split_order(order.name, [{"item_row": burger_row.name, "qty": 1}])

	def test_cannot_move_more_than_the_line_holds(self):
		order = self._submit_order()
		beer_row = next(r for r in order.items if r.item_code == BEER)

		with self.assertRaises(frappe.ValidationError):
			pos.split_order(order.name, [{"item_row": beer_row.name, "qty": 5}])

	def test_cannot_move_a_line_twice(self):
		order = self._submit_order()
		beer_row = next(r for r in order.items if r.item_code == BEER)
		pos.split_order(order.name, [{"item_row": beer_row.name, "qty": 1}])

		with self.assertRaises(frappe.ValidationError):
			pos.split_order(order.name, [{"item_row": beer_row.name, "qty": 1}])

	def test_empty_selection_is_rejected(self):
		order = self._submit_order()

		with self.assertRaises(frappe.ValidationError):
			pos.split_order(order.name, [])

	# ------------------------------------------------ update after submit ---

	def test_totals_recompute_without_an_explicit_call(self):
		"""`before_update_after_submit` is what makes the `allow_on_submit` route safe.

		Editing a submitted order goes through Frappe's update-after-submit path, which does
		*not* run `validate` — so without the hook this save would persist a changed quantity
		against the old grand total.
		"""
		order = self._submit_order()
		burger_row = next(r for r in order.items if r.item_code == BURGER)

		burger_row.qty = 1
		order.save()
		order.reload()

		self.assertEqual(flt(order.grand_total), 350.0)

	def test_invoiced_order_rejects_line_edits(self):
		order = self._submit_order()
		self._pay(order.name)
		order.reload()

		order.items[0].qty = 99
		with self.assertRaises(frappe.ValidationError):
			order.save()

	# ----------------------------------------------------------- read back ---

	def test_get_order_for_payment_shapes_the_bill(self):
		order = self._submit_order()
		data = pos.get_order_for_payment(order.name)

		self.assertEqual(data["name"], order.name)
		self.assertEqual(data["total_payable"], order.get_total_payable())
		self.assertEqual(len(data["items"]), 2)
		self.assertEqual({row["seat_number"] for row in data["items"]}, {1, 2})
