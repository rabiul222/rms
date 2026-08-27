# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Reordering and Material Requests — FR-09, BP-05."""

import frappe
from frappe.tests.utils import FrappeTestCase
from frappe.utils import flt

from rms.api import procurement
from rms.rms.report.rms_reorder_suggestions import rms_reorder_suggestions
from rms.tests.fixtures import ensure_outlet, ensure_raw_material, ensure_stocked_kitchen


class TestRMSProcurement(FrappeTestCase):
	@classmethod
	def setUpClass(cls):
		super().setUpClass()
		cls.outlet = ensure_outlet()
		cls.warehouse = ensure_stocked_kitchen(cls.outlet)
		cls.company = frappe.db.get_value("RMS Restaurant Outlet", cls.outlet, "company")
		frappe.db.commit()

	def setUp(self):
		self._clear_requests()

	def tearDown(self):
		self._clear_requests()

	# -------------------------------------------------------------- helpers ---

	def _clear_requests(self):
		for name in frappe.get_all("Material Request", filters={"rms_outlet": self.outlet}, pluck="name"):
			doc = frappe.get_doc("Material Request", name)
			if doc.docstatus == 1:
				doc.cancel()
			frappe.delete_doc("Material Request", name, force=True, ignore_permissions=True)

	def _consume(self, item_code, qty):
		"""Issue stock so the item shows real outward movement."""
		entry = frappe.get_doc(
			{
				"doctype": "Stock Entry",
				"stock_entry_type": "Material Issue",
				"purpose": "Material Issue",
				"company": self.company,
				"items": [{"item_code": item_code, "qty": qty, "s_warehouse": self.warehouse}],
			}
		)
		entry.flags.ignore_permissions = True
		entry.insert()
		entry.submit()
		return entry

	def _suggestion(self, rows, item_code):
		return next((r for r in rows if r["item_code"] == item_code), None)

	def _scenario(self, consumed, remaining, uom="Gram", rate=1.0):
		"""A brand-new ingredient that has burnt `consumed` and has `remaining` left.

		Each scenario gets its own item because ERPNext's submit path commits: stock
		moves survive rollback, so a shared ingredient would carry another test's
		consumption into this one's average and make the maths unassertable.
		"""
		item_code = ensure_raw_material(f"_RMS Test Ing {frappe.generate_hash(length=8)}", rate, uom=uom)
		self._set_stock(item_code, consumed + remaining)
		self._consume(item_code, consumed)
		return item_code

	def _set_stock(self, item_code, qty):
		"""Reconcile an item to an exact quantity, so cover maths is predictable."""
		doc = frappe.get_doc(
			{
				"doctype": "Stock Reconciliation",
				"company": self.company,
				"purpose": "Stock Reconciliation",
				"items": [
					{
						"item_code": item_code,
						"warehouse": self.warehouse,
						"qty": qty,
						"valuation_rate": flt(frappe.db.get_value("Item", item_code, "valuation_rate")) or 1,
					}
				],
			}
		)
		doc.flags.ignore_permissions = True
		doc.insert()
		doc.submit()
		return doc

	# ---------------------------------------------------------- suggestions ---

	def test_unused_ingredients_are_not_suggested(self):
		"""A kitchen should never be told to reorder something it never touches."""
		idle = ensure_raw_material(f"_RMS Test Ing {frappe.generate_hash(length=8)}", 1.0, uom="Gram")
		self._set_stock(idle, 500)  # in stock, but never consumed

		rows = procurement.get_reorder_suggestions(self.outlet, history_days=14)

		self.assertIsNone(self._suggestion(rows, idle))
		# Everything that *is* suggested must have real demand behind it.
		for row in rows:
			self.assertGreater(flt(row["avg_daily_usage"]), 0)

	def test_consumption_drives_days_of_cover(self):
		item = self._scenario(consumed=700, remaining=100)

		rows = procurement.get_reorder_suggestions(self.outlet, history_days=7, cover_days=7)
		row = self._suggestion(rows, item)

		self.assertIsNotNone(row, "consumed item missing from suggestions")
		self.assertAlmostEqual(row["avg_daily_usage"], 100.0, places=1)  # 700 / 7
		self.assertAlmostEqual(row["days_of_cover"], 1.0, places=1)  # 100 on hand
		self.assertEqual(row["urgency"], "Critical")
		# Top up to 7 days of cover: 700 target - 100 on hand.
		self.assertAlmostEqual(row["suggested_qty"], 600.0, places=1)

	def test_plentiful_stock_is_not_urgent(self):
		item = self._scenario(consumed=70, remaining=1000)

		rows = procurement.get_reorder_suggestions(self.outlet, history_days=7, cover_days=7)
		row = self._suggestion(rows, item)

		self.assertEqual(row["urgency"], "OK")
		self.assertEqual(flt(row["suggested_qty"]), 0.0)

	def test_requested_stock_counts_towards_cover(self):
		"""Otherwise every run would re-suggest what was requested yesterday."""
		item = self._scenario(consumed=700, remaining=100)

		before = self._suggestion(
			procurement.get_reorder_suggestions(self.outlet, history_days=7, cover_days=7),
			item,
		)

		request = frappe.get_doc(
			{
				"doctype": "Material Request",
				"material_request_type": "Purchase",
				"company": self.company,
				"schedule_date": frappe.utils.add_days(frappe.utils.nowdate(), 1),
				"rms_outlet": self.outlet,
				"items": [
					{
						"item_code": item,
						"qty": 600,
						"warehouse": self.warehouse,
						"schedule_date": frappe.utils.add_days(frappe.utils.nowdate(), 1),
					}
				],
			}
		)
		request.flags.ignore_permissions = True
		request.insert()
		request.submit()

		after = self._suggestion(
			procurement.get_reorder_suggestions(self.outlet, history_days=7, cover_days=7),
			item,
		)

		self.assertGreater(flt(after["ordered_qty"]), 0)
		self.assertGreater(after["days_of_cover"], before["days_of_cover"])
		self.assertLess(after["suggested_qty"], before["suggested_qty"])

	def test_outlet_without_warehouse_is_rejected(self):
		original = frappe.db.get_value("RMS Restaurant Outlet", self.outlet, "warehouse")
		frappe.db.set_value("RMS Restaurant Outlet", self.outlet, "warehouse", None)
		frappe.clear_cache(doctype="RMS Restaurant Outlet")

		try:
			with self.assertRaises(frappe.ValidationError):
				procurement.get_reorder_suggestions(self.outlet)
		finally:
			frappe.db.set_value("RMS Restaurant Outlet", self.outlet, "warehouse", original)
			frappe.clear_cache(doctype="RMS Restaurant Outlet")

	# ------------------------------------------------------ material request ---

	def test_material_request_is_created_as_a_draft(self):
		item = self._scenario(consumed=700, remaining=100)

		result = procurement.create_material_request(self.outlet)
		request = frappe.get_doc("Material Request", result["material_request"])

		# Nothing may be ordered without a human submitting it.
		self.assertEqual(request.docstatus, 0)
		self.assertEqual(request.material_request_type, "Purchase")
		self.assertEqual(request.rms_outlet, self.outlet)
		self.assertIn(item, [i.item_code for i in request.items])

		row = next(i for i in request.items if i.item_code == item)
		self.assertEqual(row.warehouse, self.warehouse)
		self.assertGreater(flt(row.qty), 0)

	def test_explicit_rows_override_the_suggestion(self):
		item = self._scenario(consumed=700, remaining=100)

		result = procurement.create_material_request(
			self.outlet, items=[{"item_code": item, "suggested_qty": 42}]
		)
		request = frappe.get_doc("Material Request", result["material_request"])

		self.assertEqual(len(request.items), 1)
		self.assertAlmostEqual(flt(request.items[0].qty), 42.0)

	def test_nothing_to_order_is_rejected(self):
		item = self._scenario(consumed=7, remaining=100000)

		with self.assertRaises(frappe.ValidationError):
			procurement.create_material_request(self.outlet, items=[{"item_code": item, "suggested_qty": 0}])

	# ---------------------------------------------------------- auto-reorder ---

	def test_auto_reorder_skips_outlets_that_opted_out(self):
		frappe.db.set_value("RMS Restaurant Outlet", self.outlet, "auto_reorder", 0)
		frappe.clear_cache(doctype="RMS Restaurant Outlet")

		self._scenario(consumed=700, remaining=100)

		self.assertEqual(procurement.auto_create_reorder_requests(), [])

	def test_auto_reorder_does_not_stack_drafts(self):
		self._scenario(consumed=700, remaining=100)
		procurement.create_material_request(self.outlet)

		frappe.db.set_value("RMS Restaurant Outlet", self.outlet, "auto_reorder", 1)
		frappe.clear_cache(doctype="RMS Restaurant Outlet")

		try:
			# A draft is already waiting, so the daily job must leave it alone.
			self.assertEqual(procurement.auto_create_reorder_requests(), [])
		finally:
			frappe.db.set_value("RMS Restaurant Outlet", self.outlet, "auto_reorder", 0)
			frappe.clear_cache(doctype="RMS Restaurant Outlet")

	# --------------------------------------------------------------- report ---

	def test_report_runs_and_filters_to_below_cover(self):
		self._scenario(consumed=700, remaining=100)

		_columns, rows, _msg, _chart, summary = rms_reorder_suggestions.execute(
			{"outlet": self.outlet, "history_days": 7, "cover_days": 7, "only_below_cover": 1}
		)

		self.assertTrue(rows)
		self.assertTrue(all(r["urgency"] != "OK" for r in rows))

		labels = {s["label"] for s in summary}
		self.assertIn("Critical", labels)
		self.assertIn("Estimated Order Value", labels)

	def test_report_requires_an_outlet(self):
		with self.assertRaises(frappe.ValidationError):
			rms_reorder_suggestions.execute({"history_days": 7})
