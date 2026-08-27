# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Recipe costing and sale-driven stock depletion — FR-08, BP-06, BG-03."""

import frappe
from frappe.tests.utils import FrappeTestCase

from rms.api import pos
from rms.controllers import stock_controller
from rms.rms.doctype.rms_recipe.rms_recipe import clear_recipe_cache
from rms.tests.fixtures import (
	BEEF,
	BEER,
	BUN,
	BURGER,
	close_open_shifts,
	ensure_outlet,
	ensure_raw_material,
	ensure_stocked_kitchen,
	open_test_shift,
)


class TestRMSStockDepletion(FrappeTestCase):
	@classmethod
	def setUpClass(cls):
		super().setUpClass()
		cls.outlet = ensure_outlet()
		cls.warehouse = ensure_stocked_kitchen(cls.outlet)
		clear_recipe_cache(BURGER)
		frappe.db.commit()

	def setUp(self):
		close_open_shifts(self.outlet)
		self.shift = open_test_shift(self.outlet)
		clear_recipe_cache(BURGER)

	def tearDown(self):
		close_open_shifts(self.outlet)

	# -------------------------------------------------------------- helpers ---

	def _table(self):
		name = f"{self.outlet} - T1"
		frappe.db.set_value(
			"RMS Dining Table",
			name,
			{"status": "Available", "current_active_order": None, "occupied_since": None},
		)
		return name

	def _sell(self, items):
		"""Submit and settle an order, returning the resulting Sales Invoice name."""
		payload = {
			"outlet": self.outlet,
			"order_type": "Counter",
			"shift_session": self.shift.name,
			"items": items,
		}
		result = pos.submit_pos_order(payload)
		settled = pos.settle_order(
			result["order_id"],
			[{"mode_of_payment": "Cash", "amount": result["grand_total"]}],
		)
		return settled["invoice_id"], result["order_id"]

	def _issue_for(self, rms_order):
		name = frappe.db.get_value("Stock Entry", {"rms_order": rms_order, "docstatus": 1}, "name")
		return frappe.get_doc("Stock Entry", name) if name else None

	# -------------------------------------------------------------- costing ---

	def test_recipe_costing_and_food_cost_percentage(self):
		recipe = frappe.get_doc("RMS Recipe", BURGER)

		beef = next(r for r in recipe.ingredients if r.raw_material_item == BEEF)
		self.assertAlmostEqual(beef.effective_qty, 110.0)  # 100 g + 10% wastage
		self.assertAlmostEqual(beef.amount, 110.0)  # 110 g at 1.0/g

		self.assertAlmostEqual(recipe.total_cost, 130.0)  # 110 beef + 20 bun
		self.assertAlmostEqual(recipe.selling_rate, 200.0)
		self.assertAlmostEqual(recipe.food_cost_percentage, 65.0)
		self.assertAlmostEqual(recipe.gross_margin, 70.0)

	def test_recipe_rejects_self_reference(self):
		recipe = frappe.get_doc("RMS Recipe", BURGER)
		recipe.append("ingredients", {"raw_material_item": BURGER, "qty": 1})

		with self.assertRaises(frappe.ValidationError):
			recipe.save()

	def test_recipe_rejects_impossible_wastage(self):
		recipe = frappe.get_doc("RMS Recipe", BURGER)
		recipe.ingredients[0].wastage_percentage = 100

		with self.assertRaises(frappe.ValidationError):
			recipe.save()

	# ------------------------------------------------------------- depletion ---

	def test_sale_issues_recipe_ingredients(self):
		invoice, rms_order = self._sell(
			[{"item_code": BURGER, "qty": 2, "rate": 200, "course": "Main Course"}]
		)

		entry = self._issue_for(rms_order)
		self.assertIsNotNone(entry, "no Stock Entry was created for the sale")
		self.assertEqual(entry.stock_entry_type, "Material Issue")
		self.assertEqual(entry.docstatus, 1)

		issued = {row.item_code: row.qty for row in entry.items}
		self.assertAlmostEqual(issued[BEEF], 220.0)  # 2 burgers x 110 g
		self.assertAlmostEqual(issued[BUN], 4.0)  # 2 burgers x 2
		self.assertEqual(frappe.db.get_value("Stock Entry", entry.name, "rms_order"), rms_order)

		# The sale itself is untouched by the depletion.
		self.assertEqual(frappe.db.get_value("Sales Invoice", invoice, "docstatus"), 1)

	def test_ingredients_aggregate_into_single_rows(self):
		"""Two burger lines must not produce two beef rows."""
		_invoice, rms_order = self._sell(
			[
				{"item_code": BURGER, "qty": 1, "rate": 200, "course": "Main Course"},
				{"item_code": BURGER, "qty": 3, "rate": 200, "course": "Main Course"},
			]
		)

		entry = self._issue_for(rms_order)
		beef_rows = [r for r in entry.items if r.item_code == BEEF]
		self.assertEqual(len(beef_rows), 1)
		self.assertAlmostEqual(beef_rows[0].qty, 440.0)  # 4 burgers x 110 g

	def test_split_bill_consumes_each_portion_exactly_once(self):
		"""A split divides who pays, never how much food left the kitchen (FR-03-003).

		Both halves of a split settle to their own Sales Invoice, and each invoice depletes
		stock independently — so the arithmetic that moves lines between the two orders is
		also the arithmetic deciding inventory. Four burgers split 1/3 must issue exactly the
		beef for four, or every food-cost variance figure BG-03 exists for is wrong.
		"""
		payload = {
			"outlet": self.outlet,
			"order_type": "Counter",
			"shift_session": self.shift.name,
			"items": [{"item_code": BURGER, "qty": 4, "rate": 200, "course": "Main Course"}],
		}
		parent = frappe.get_doc("RMS Order", pos.submit_pos_order(payload)["order_id"])

		split = pos.split_order(parent.name, [{"item_row": parent.items[0].name, "qty": 1}])
		for order in (parent.name, split["order_id"]):
			doc = frappe.get_doc("RMS Order", order)
			pos.settle_order(order, [{"mode_of_payment": "Cash", "amount": doc.get_total_payable()}])

		issued = 0.0
		for order in (parent.name, split["order_id"]):
			entry = self._issue_for(order)
			self.assertIsNotNone(entry, f"no Stock Entry for {order}")
			issued += sum(row.qty for row in entry.items if row.item_code == BEEF)

		self.assertAlmostEqual(issued, 440.0)  # 4 burgers x 110 g, not 3 and not 5

	def test_item_without_recipe_is_skipped(self):
		_invoice, rms_order = self._sell(
			[
				{"item_code": BURGER, "qty": 1, "rate": 200, "course": "Main Course"},
				{"item_code": BEER, "qty": 2, "rate": 150, "course": "Beverage"},
			]
		)

		entry = self._issue_for(rms_order)
		self.assertNotIn(BEER, [r.item_code for r in entry.items])
		self.assertEqual({BEEF, BUN}, {r.item_code for r in entry.items})

	def test_sale_with_no_recipes_creates_no_entry(self):
		_invoice, rms_order = self._sell([{"item_code": BEER, "qty": 1, "rate": 150, "course": "Beverage"}])
		self.assertIsNone(self._issue_for(rms_order))

	def test_outlet_flag_disables_depletion(self):
		frappe.db.set_value("RMS Restaurant Outlet", self.outlet, "deplete_stock_on_sale", 0)
		frappe.clear_cache(doctype="RMS Restaurant Outlet")

		try:
			_invoice, rms_order = self._sell(
				[{"item_code": BURGER, "qty": 1, "rate": 200, "course": "Main Course"}]
			)
			self.assertIsNone(self._issue_for(rms_order))
		finally:
			frappe.db.set_value("RMS Restaurant Outlet", self.outlet, "deplete_stock_on_sale", 1)
			frappe.clear_cache(doctype="RMS Restaurant Outlet")

	# ---------------------------------------------------------------- safety ---

	def test_depletion_failure_does_not_roll_back_the_sale(self):
		"""The whole point of the savepoint: a stock error must not block payment."""
		herb = ensure_raw_material(f"{BURGER} Missing Herb", 5.0)

		recipe = frappe.get_doc("RMS Recipe", BURGER)
		recipe.append("ingredients", {"raw_material_item": herb, "qty": 1, "wastage_percentage": 0})
		recipe.save()
		clear_recipe_cache(BURGER)

		allow_negative = frappe.db.get_single_value("Stock Settings", "allow_negative_stock")
		frappe.db.set_single_value("Stock Settings", "allow_negative_stock", 0)

		try:
			# The herb has never been received, so the Material Issue must fail.
			invoice, rms_order = self._sell(
				[{"item_code": BURGER, "qty": 1, "rate": 200, "course": "Main Course"}]
			)

			self.assertEqual(
				frappe.db.get_value("Sales Invoice", invoice, "docstatus"),
				1,
				"the sale was rolled back by a stock failure",
			)
			self.assertIsNone(self._issue_for(rms_order))
		finally:
			frappe.db.set_single_value("Stock Settings", "allow_negative_stock", allow_negative)
			recipe.reload()
			recipe.ingredients = [r for r in recipe.ingredients if r.raw_material_item != herb]
			recipe.save()
			clear_recipe_cache(BURGER)

	def test_cancelling_the_invoice_reverses_the_issue(self):
		invoice, rms_order = self._sell(
			[{"item_code": BURGER, "qty": 1, "rate": 200, "course": "Main Course"}]
		)
		entry = self._issue_for(rms_order)
		self.assertIsNotNone(entry)

		doc = frappe.get_doc("Sales Invoice", invoice)
		doc.flags.ignore_permissions = True
		doc.cancel()

		self.assertEqual(frappe.db.get_value("Stock Entry", entry.name, "docstatus"), 2)

	# --------------------------------------------------------------- reporting ---

	def test_theoretical_usage_report(self):
		self._sell([{"item_code": BURGER, "qty": 2, "rate": 200, "course": "Main Course"}])

		today = frappe.utils.nowdate()
		rows = stock_controller.get_theoretical_usage(self.outlet, today, today)
		usage = {r["item_code"]: r["issued_qty"] for r in rows}

		self.assertIn(BEEF, usage)
		self.assertGreaterEqual(usage[BEEF], 220.0)
