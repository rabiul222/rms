# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""The RMS reports — FR-15, FR-20-002, FR-08-003.

A Script Report that raises is invisible until someone opens it, so every report is
executed here against real orders rather than merely checked for registration.

The dev site accumulates committed orders across runs, so assertions are written to
be robust to pre-existing rows: they check this test's own contribution is present
and correct rather than asserting on whole-table totals.
"""

import frappe
from frappe.tests.utils import FrappeTestCase
from frappe.utils import add_to_date, flt, now_datetime, nowdate

from rms.api import guest, kds, pos
from rms.rms.doctype.rms_recipe.rms_recipe import clear_recipe_cache
from rms.rms.report.rms_active_orders import rms_active_orders
from rms.rms.report.rms_daily_sales_summary import rms_daily_sales_summary
from rms.rms.report.rms_kitchen_display import rms_kitchen_display
from rms.rms.report.rms_menu_engineering import rms_menu_engineering
from rms.rms.report.rms_qr_orders import rms_qr_orders
from rms.rms.report.rms_stock_variance import rms_stock_variance
from rms.rms.report.rms_void_and_discount_audit import rms_void_and_discount_audit
from rms.tests.fixtures import (
	BEEF,
	BEER,
	BURGER,
	close_open_shifts,
	ensure_outlet,
	ensure_stocked_kitchen,
	open_test_shift,
	set_qr_config,
)


class TestRMSReports(FrappeTestCase):
	@classmethod
	def setUpClass(cls):
		super().setUpClass()
		cls.outlet = ensure_outlet()
		ensure_stocked_kitchen(cls.outlet)
		clear_recipe_cache(BURGER)
		frappe.db.commit()

	def setUp(self):
		close_open_shifts(self.outlet)
		self.shift = open_test_shift(self.outlet)
		clear_recipe_cache(BURGER)

	def tearDown(self):
		close_open_shifts(self.outlet)

	# -------------------------------------------------------------- helpers ---

	@property
	def filters(self):
		return {"outlet": self.outlet, "from_date": nowdate(), "to_date": nowdate()}

	def _sell(self, items, discount=0, settle=True):
		payload = {
			"outlet": self.outlet,
			"order_type": "Counter",
			"shift_session": self.shift.name,
			"discount_amount": discount,
			"items": items,
		}
		result = pos.submit_pos_order(payload)
		if settle:
			pos.settle_order(
				result["order_id"],
				[{"mode_of_payment": "Cash", "amount": result["grand_total"]}],
			)
		return result

	def _burger(self, qty=1):
		return {"item_code": BURGER, "qty": qty, "rate": 200, "course": "Main Course"}

	def _beer(self, qty=1):
		return {"item_code": BEER, "qty": qty, "rate": 150, "course": "Beverage"}

	@staticmethod
	def _fieldnames(columns):
		return [c["fieldname"] for c in columns]

	# ------------------------------------------------------- daily summary ---

	def test_daily_sales_summary_runs_and_totals(self):
		self._sell([self._burger(2), self._beer(1)])

		columns, rows = rms_daily_sales_summary.execute(self.filters)

		self.assertIn("grand_total", self._fieldnames(columns))
		# A Cash tender column is added dynamically because Cash was actually used.
		self.assertIn("cash", self._fieldnames(columns))

		counter = [r for r in rows if r["order_type"] == "Counter"]
		self.assertTrue(counter, "no Counter row in the summary")

		row = counter[0]
		self.assertGreaterEqual(row["order_count"], 1)
		self.assertGreaterEqual(flt(row["grand_total"]), 550)
		self.assertGreaterEqual(flt(row["cash"]), 550)
		# Average ticket must be internally consistent.
		self.assertAlmostEqual(
			flt(row["average_ticket"]),
			flt(row["grand_total"]) / row["order_count"],
			places=2,
		)

	def test_daily_summary_rejects_missing_outlet(self):
		with self.assertRaises(frappe.ValidationError):
			rms_daily_sales_summary.execute({"from_date": nowdate()})

	# ----------------------------------------------------- menu engineering ---

	def test_menu_engineering_classifies_dishes(self):
		self._sell([self._burger(5), self._beer(1)])

		_columns, rows = rms_menu_engineering.execute(self.filters)
		by_item = {r["item_code"]: r for r in rows}

		burger = by_item[BURGER]
		self.assertAlmostEqual(flt(burger["unit_cost"]), 130.0)
		# 130 cost on a 200 dish.
		self.assertAlmostEqual(flt(burger["food_cost_percentage"]), 65.0, places=1)
		self.assertAlmostEqual(
			flt(burger["gross_margin"]),
			flt(burger["revenue"]) - flt(burger["total_cost"]),
			places=2,
		)
		self.assertIn(burger["classification"], ("Star", "Plowhorse"))

		# Beer has no recipe, so it cannot be judged on profitability.
		self.assertEqual(by_item[BEER]["classification"], "No Recipe")
		self.assertEqual(flt(by_item[BEER]["unit_cost"]), 0.0)

	def test_menu_engineering_popularity_sums_to_100(self):
		self._sell([self._burger(3), self._beer(2)])

		_columns, rows = rms_menu_engineering.execute(self.filters)
		total = sum(flt(r["popularity_percentage"]) for r in rows)

		self.assertAlmostEqual(total, 100.0, places=4)

	# --------------------------------------------------------- void audit ---

	def test_void_and_discount_audit_captures_both(self):
		voided = self._sell([self._burger(1), self._beer(2)], settle=False)
		order = frappe.get_doc("RMS Order", voided["order_id"])
		beer_row = next(i for i in order.items if i.item_code == BEER)
		pos.void_order_item(order.name, beer_row.name, "Spilled by server")

		self._sell([self._burger(1)], discount=25)

		result = rms_void_and_discount_audit.execute(self.filters)
		columns, rows, _msg, _chart, summary = result

		self.assertIn("entry_type", self._fieldnames(columns))

		types = {r["entry_type"] for r in rows}
		self.assertIn("Void", types)
		self.assertIn("Discount", types)

		void_rows = [r for r in rows if r["entry_type"] == "Void"]
		mine = [r for r in void_rows if r["rms_order"] == order.name]
		self.assertEqual(len(mine), 1)
		self.assertEqual(mine[0]["item_code"], BEER)
		self.assertEqual(mine[0]["reason"], "Spilled by server")
		self.assertEqual(mine[0]["user"], frappe.session.user)

		# The summary is the point of the report: it must quantify exposure.
		labels = {s["label"] for s in summary}
		self.assertIn("Voided Lines", labels)
		self.assertIn("Voided Value", labels)

	# ------------------------------------------------------ stock variance ---

	def test_stock_variance_matches_when_only_recipes_moved_stock(self):
		self._sell([self._burger(2)])

		_columns, rows = rms_stock_variance.execute(self.filters)
		beef = next((r for r in rows if r["item_code"] == BEEF), None)

		self.assertIsNotNone(beef, "beef did not appear in the variance report")
		self.assertGreaterEqual(flt(beef["theoretical_qty"]), 220.0)
		# Nothing but RMS issued this ingredient, so the two sides agree.
		self.assertAlmostEqual(flt(beef["actual_qty"]), flt(beef["theoretical_qty"]), places=2)
		self.assertAlmostEqual(flt(beef["variance_qty"]), 0.0, places=2)

	def test_unlogged_wastage_shows_up_as_variance(self):
		self._sell([self._burger(1)])

		_columns, before = rms_stock_variance.execute(self.filters)
		baseline = next(r for r in before if r["item_code"] == BEEF)

		# A cook throws away 50 g without it ever touching a recipe.
		warehouse = frappe.db.get_value("RMS Restaurant Outlet", self.outlet, "warehouse")
		waste = frappe.get_doc(
			{
				"doctype": "Stock Entry",
				"stock_entry_type": "Material Issue",
				"purpose": "Material Issue",
				"company": frappe.db.get_value("RMS Restaurant Outlet", self.outlet, "company"),
				"items": [{"item_code": BEEF, "qty": 50, "s_warehouse": warehouse}],
			}
		)
		waste.flags.ignore_permissions = True
		waste.insert()
		waste.submit()

		_columns, after = rms_stock_variance.execute(self.filters)
		beef = next(r for r in after if r["item_code"] == BEEF)

		self.assertAlmostEqual(flt(beef["theoretical_qty"]), flt(baseline["theoretical_qty"]), places=2)
		self.assertAlmostEqual(flt(beef["actual_qty"]), flt(baseline["actual_qty"]) + 50, places=2)
		self.assertAlmostEqual(flt(beef["variance_qty"]), 50.0, places=2)
		self.assertGreater(flt(beef["variance_value"]), 0)

	def test_stock_variance_rejects_outlet_without_warehouse(self):
		original = frappe.db.get_value("RMS Restaurant Outlet", self.outlet, "warehouse")
		frappe.db.set_value("RMS Restaurant Outlet", self.outlet, "warehouse", None)

		try:
			with self.assertRaises(frappe.ValidationError):
				rms_stock_variance.execute(self.filters)
		finally:
			frappe.db.set_value("RMS Restaurant Outlet", self.outlet, "warehouse", original)

	# ------------------------------------------------------- active orders ---

	def test_active_orders_lists_unpaid_and_flags_them_settleable(self):
		unpaid = self._sell([self._burger(2)], settle=False)

		_columns, rows, _msg, _chart, _summary = rms_active_orders.execute({"outlet": self.outlet})

		row = next((r for r in rows if r["name"] == unpaid["order_id"]), None)
		self.assertIsNotNone(row, "an unpaid order is missing from the active list")
		# `can_settle` is what the .js reads to decide whether a row gets Pay/Split/Cancel.
		self.assertEqual(row["can_settle"], 1)
		self.assertFalse(row["sales_invoice"])

	def test_active_orders_hides_settled_by_default(self):
		settled = self._sell([self._burger(1)])

		_columns, rows, _msg, _chart, _summary = rms_active_orders.execute({"outlet": self.outlet})

		self.assertNotIn(settled["order_id"], [r["name"] for r in rows])

	def test_active_orders_includes_settled_when_asked(self):
		settled = self._sell([self._burger(1)])

		_columns, rows, _msg, _chart, _summary = rms_active_orders.execute(
			{
				"outlet": self.outlet,
				"include_settled": 1,
				"from_date": nowdate(),
				"to_date": nowdate(),
			}
		)

		row = next((r for r in rows if r["name"] == settled["order_id"]), None)
		self.assertIsNotNone(row)
		# Settled: no Pay, no Split, no Cancel — only Open and Receipt.
		self.assertEqual(row["can_settle"], 0)
		self.assertTrue(row["sales_invoice"])

	def test_active_orders_refuses_settled_without_a_date_range(self):
		"""A whole trading history pulled into a datatable by accident is a hung page."""
		with self.assertRaises(frappe.ValidationError):
			rms_active_orders.execute({"outlet": self.outlet, "include_settled": 1})

	def test_active_orders_rejects_missing_outlet(self):
		with self.assertRaises(frappe.ValidationError):
			rms_active_orders.execute({})

	def test_active_orders_summary_quantifies_what_is_owed(self):
		self._sell([self._burger(2)], settle=False)

		_columns, _rows, _msg, _chart, summary = rms_active_orders.execute({"outlet": self.outlet})

		labels = {s["label"] for s in summary}
		self.assertIn("Awaiting Payment", labels)

		owed = next(s for s in summary if s["label"] == "Value Outstanding")
		self.assertGreater(flt(owed["value"]), 0)

	def test_active_orders_separates_late_from_stale_orders(self):
		late = self._sell([self._burger(1)], settle=False)
		stale = self._sell([self._burger(1)], settle=False)

		frappe.db.set_value(
			"RMS Order",
			late["order_id"],
			"order_time",
			add_to_date(now_datetime(), minutes=-(rms_active_orders.LATE_MINUTES + 5)),
		)
		frappe.db.set_value(
			"RMS Order",
			stale["order_id"],
			"order_time",
			add_to_date(now_datetime(), minutes=-(rms_active_orders.STALE_MINUTES + 5)),
		)

		_columns, rows, _msg, _chart, summary = rms_active_orders.execute({"outlet": self.outlet})
		by_order = {r["name"]: r for r in rows}

		self.assertEqual(by_order[late["order_id"]]["is_late"], 1)
		self.assertEqual(by_order[late["order_id"]]["is_stale"], 0)
		self.assertEqual(by_order[stale["order_id"]]["is_late"], 0)
		self.assertEqual(by_order[stale["order_id"]]["is_stale"], 1)

		labels = {s["label"] for s in summary}
		self.assertIn("Late 20-60 min", labels)
		self.assertIn("Stale > 60 min", labels)

	def test_active_orders_carries_the_split_lineage(self):
		"""A split share must be findable from the bill it came off."""
		parent = self._sell([self._burger(2)], settle=False)
		doc = frappe.get_doc("RMS Order", parent["order_id"])
		child = pos.split_order(doc.name, [{"item_row": doc.items[0].name, "qty": 1}])

		_columns, rows, _msg, _chart, _summary = rms_active_orders.execute({"outlet": self.outlet})

		share = next(r for r in rows if r["name"] == child["order_id"])
		self.assertEqual(share["split_from"], doc.name)

	# ----------------------------------------------------- kitchen display ---

	def _tickets_for(self, order_id, **filters):
		"""The report's rows for one order — the dev site carries hundreds of others."""
		_columns, rows, _msg, _chart, _summary = rms_kitchen_display.execute(
			{"outlet": self.outlet, **filters}
		)
		return [r for r in rows if r["order"] == order_id]

	def test_kitchen_display_lists_live_tickets_with_what_is_on_them(self):
		sale = self._sell([self._burger(2), self._beer(1)], settle=False)

		rows = self._tickets_for(sale["order_id"])

		# Burger and beer route to different stations, so one order is two tickets.
		self.assertEqual(len(rows), 2)

		burger = next(r for r in rows if BURGER in r["item_summary"])
		self.assertEqual(burger["status"], "Queued")
		self.assertEqual(burger["is_live"], 1)
		# A cook reading the row must not have to open the ticket to see the plate.
		self.assertIn("2 × ", burger["item_summary"])  # noqa: RUF001 — U+00D7, as on the KDS card
		self.assertEqual(burger["total_qty"], 2)
		self.assertEqual(burger["pending_items"], 1)
		# Nothing is ready yet, so there is no ticket time to report.
		self.assertEqual(burger["prep_minutes"], 0)

	def test_kitchen_display_offers_only_the_transitions_the_api_allows(self):
		sale = self._sell([self._burger(1)], settle=False)
		ticket = self._tickets_for(sale["order_id"])[0]["name"]

		# Queued: advance to Preparing, and Bump as the escape hatch.
		row = next(r for r in self._tickets_for(sale["order_id"]) if r["name"] == ticket)
		self.assertEqual(row["next_status"], "Preparing")
		self.assertEqual(row["can_bump"], 1)
		self.assertEqual(row["can_recall"], 0)

		kds.update_item_status(ticket, "Preparing")
		row = next(r for r in self._tickets_for(sale["order_id"]) if r["name"] == ticket)
		self.assertEqual(row["next_status"], "Ready")
		self.assertEqual(row["can_bump"], 1)

		kds.update_item_status(ticket, "Ready")
		row = next(r for r in self._tickets_for(sale["order_id"]) if r["name"] == ticket)
		# Bump is now the advance itself, so it must not also appear as the escape hatch.
		self.assertEqual(row["next_status"], "Bumped")
		self.assertEqual(row["can_bump"], 0)
		# Ready → Preparing is the one legal backward move, drawn as Recall.
		self.assertEqual(row["can_recall"], 1)

	def test_kitchen_display_hides_bumped_by_default(self):
		sale = self._sell([self._burger(1)], settle=False)
		ticket = self._tickets_for(sale["order_id"])[0]["name"]

		kds.update_item_status(ticket, "Ready")
		kds.bump_ticket(ticket)

		self.assertEqual(self._tickets_for(sale["order_id"]), [])

	def test_kitchen_display_includes_bumped_when_asked_and_freezes_their_age(self):
		sale = self._sell([self._burger(1)], settle=False)
		ticket = self._tickets_for(sale["order_id"])[0]["name"]

		kds.update_item_status(ticket, "Ready")
		kds.bump_ticket(ticket)

		rows = self._tickets_for(sale["order_id"], include_bumped=1, from_date=nowdate(), to_date=nowdate())

		row = next(r for r in rows if r["name"] == ticket)
		self.assertEqual(row["status"], "Bumped")
		self.assertEqual(row["is_live"], 0)
		# A bumped ticket is history: it must never be counted as late, or last night's
		# service reads as one long emergency.
		self.assertEqual(row["is_late"], 0)
		# Fired and bumped within the same test, so the frozen age is 0 rather than
		# "however long ago this ran".
		self.assertEqual(row["age_minutes"], 0)
		# No advance button at all — a bumped ticket cannot move.
		self.assertEqual(row["next_status"], "")
		self.assertEqual(row["can_bump"], 0)

	def test_kitchen_display_filters_to_one_station(self):
		sale = self._sell([self._burger(1), self._beer(1)], settle=False)
		kitchen = f"{self.outlet} - Kitchen"

		rows = self._tickets_for(sale["order_id"], station=kitchen)

		self.assertEqual(len(rows), 1)
		self.assertEqual(rows[0]["station"], kitchen)
		self.assertIn(BURGER, rows[0]["item_summary"])

	def test_kitchen_display_surfaces_the_note_that_matters(self):
		"""An allergy note is the reason to read a row rather than open the ticket."""
		item = self._burger(1)
		item["special_instructions"] = "No sesame — allergy"
		sale = self._sell([item], settle=False)

		rows = self._tickets_for(sale["order_id"])

		self.assertIn("No sesame — allergy", rows[0]["notes"])

	def test_kitchen_display_summary_counts_the_pass(self):
		sale = self._sell([self._burger(1)], settle=False)
		ticket = self._tickets_for(sale["order_id"])[0]["name"]
		kds.update_item_status(ticket, "Ready")

		_columns, _rows, _msg, _chart, summary = rms_kitchen_display.execute({"outlet": self.outlet})

		labels = {s["label"] for s in summary}
		self.assertIn("Queued", labels)
		# Plates going cold while nobody collects them is the number this report is for.
		waiting = next(s for s in summary if s["label"] == "Waiting at Pass")
		self.assertGreaterEqual(waiting["value"], 1)

	def test_kitchen_display_refuses_bumped_without_a_date_range(self):
		"""Every plate the kitchen has ever sent, pulled into a datatable, is a hung page."""
		with self.assertRaises(frappe.ValidationError):
			rms_kitchen_display.execute({"outlet": self.outlet, "include_bumped": 1})

	def test_kitchen_display_rejects_missing_outlet(self):
		with self.assertRaises(frappe.ValidationError):
			rms_kitchen_display.execute({})


class TestRMSQROrdersReport(FrappeTestCase):
	"""The QR channel report — FR-12.

	Weighted toward the two numbers the report exists for: how long a guest waited for a
	member of staff, and what happened to the order. The dev site carries QR orders from
	earlier runs, so every assertion looks for this test's own row rather than asserting on
	whole-table totals.
	"""

	@classmethod
	def setUpClass(cls):
		super().setUpClass()
		cls.outlet = ensure_outlet()
		cls.table = f"{cls.outlet} - T1"
		frappe.db.commit()

	def setUp(self):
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

	@property
	def filters(self):
		return {"outlet": self.outlet, "from_date": nowdate(), "to_date": nowdate()}

	def _scan(self, **kwargs):
		return guest.place_order(self.token, [{"item_code": BURGER, "qty": 1}], **kwargs)["order_id"]

	def _row(self, rows, name):
		return next((r for r in rows if r["name"] == name), None)

	def _run(self, **overrides):
		return rms_qr_orders.execute({**self.filters, **overrides})

	# ------------------------------------------------------------ outcomes ---

	def test_a_waiting_order_is_reported_as_awaiting_approval(self):
		order = self._scan()

		_columns, rows, _msg, _chart, _summary = self._run()

		row = self._row(rows, order)
		self.assertIsNotNone(row, "a scanned order is missing from the QR report")
		self.assertEqual(row["outcome"], "Awaiting Approval")
		self.assertEqual(row["is_waiting"], 1)

	def test_an_accepted_order_is_reported_as_accepted(self):
		order = self._scan()
		pos.accept_guest_order(order)

		_c, rows, _m, _ch, _s = self._run()

		self.assertEqual(self._row(rows, order)["outcome"], "Accepted")

	def test_a_merged_order_is_reported_as_merged_not_as_waiting(self):
		"""A merged draft is still docstatus 0, so outcome cannot be read off docstatus."""
		pos.submit_pos_order(
			{
				"outlet": self.outlet,
				"order_type": "Dine-In",
				"table": self.table,
				"shift_session": self.shift.name,
				"items": [{"item_code": BEER, "qty": 1, "rate": 150, "course": "Beverage"}],
			}
		)
		order = self._scan()
		pos.accept_guest_order(order)

		_c, rows, _m, _ch, _s = self._run()

		row = self._row(rows, order)
		self.assertEqual(row["outcome"], "Merged")
		self.assertTrue(row["merged_into"])

	def test_a_turned_down_order_carries_its_reason(self):
		"""`reject_guest_order` retires the draft at docstatus 0 and puts the reason in a
		Comment, so both halves have to be read back correctly."""
		order = self._scan()
		pos.reject_guest_order(order, reason="Kitchen closing")

		_c, rows, _m, _ch, _s = self._run()

		row = self._row(rows, order)
		self.assertEqual(row["outcome"], "Turned Down")
		self.assertIn("Kitchen closing", row["decline_reason"])

	# ---------------------------------------------------------------- wait ---

	def test_the_wait_is_recorded_once_a_decision_is_made(self):
		order = self._scan()
		self.assertIsNone(frappe.db.get_value("RMS Order", order, "qr_decided_at"))

		pos.accept_guest_order(order)

		_c, rows, _m, _ch, _s = self._run()
		row = self._row(rows, order)
		self.assertIsNotNone(row["waited_minutes"], "an approved order reported no wait")
		self.assertEqual(row["qr_decided_by"], frappe.session.user)

	def test_an_ungated_order_reports_no_wait_at_all(self):
		"""`Menu + Ordering` never gates the order. Reporting that as a 0-minute approval
		would put fictional speed into the average beside it."""
		set_qr_config(self.outlet, mode="Menu + Ordering")
		order = self._scan()

		_c, rows, _m, _ch, _s = self._run()

		row = self._row(rows, order)
		self.assertEqual(row["outcome"], "Accepted")
		self.assertIsNone(row["waited_minutes"])

	def test_a_still_waiting_order_is_left_out_of_the_average(self):
		"""Its clock has not stopped, so folding it in would make the metric improve every
		time somebody refreshed the page.

		Asserted as "adding one does not move the number" rather than against a fixed
		average: the site accumulates decided QR orders across runs, and any absolute
		expectation here is only true on a site nobody has used.
		"""
		_c, _rows, _m, _ch, before = self._run()
		baseline = next(s for s in before if "Avg Wait" in s["label"])["value"]
		waiting_before = next(s for s in before if s["label"] == "Awaiting Approval")["value"]

		self._scan()

		_c, _rows, _m, _ch, after = self._run()
		self.assertEqual(
			next(s for s in after if "Avg Wait" in s["label"])["value"],
			baseline,
			"an order still waiting was folded into the average",
		)
		self.assertEqual(
			next(s for s in after if s["label"] == "Awaiting Approval")["value"],
			waiting_before + 1,
			"the waiting order was not counted as waiting",
		)

	# ------------------------------------------------------------- summary ---

	def test_the_summary_counts_what_is_waiting_and_what_was_refused(self):
		waiting = self._scan()
		declined = self._scan()
		pos.reject_guest_order(declined, reason="Wrong table")

		_c, _rows, _m, _ch, summary = self._run()
		tiles = {s["label"]: s for s in summary}

		self.assertGreaterEqual(tiles["Awaiting Approval"]["value"], 1)
		self.assertGreaterEqual(tiles["Turned Down"]["value"], 1)
		self.assertEqual(tiles["Awaiting Approval"]["indicator"], "Orange")
		self.assertEqual(tiles["Turned Down"]["indicator"], "Red")
		self.assertTrue(waiting)

	def test_a_turned_down_order_is_not_counted_as_value_ordered(self):
		"""Nothing was sold, so it must not inflate the channel's takings."""
		_c, _rows, _m, _ch, before = self._run()
		baseline = next(s for s in before if s["label"] == "Value Ordered")["value"]

		pos.reject_guest_order(self._scan(), reason="No")

		_c, _rows, _m, _ch, after = self._run()
		self.assertEqual(next(s for s in after if s["label"] == "Value Ordered")["value"], baseline)

	# -------------------------------------------------------------- shape ---

	def test_the_report_only_ever_shows_qr_orders(self):
		till = pos.submit_pos_order(
			{
				"outlet": self.outlet,
				"order_type": "Counter",
				"shift_session": self.shift.name,
				"items": [{"item_code": BURGER, "qty": 1, "rate": 200, "course": "Main Course"}],
			}
		)["order_id"]

		_c, rows, _m, _ch, _s = self._run()

		self.assertIsNone(self._row(rows, till), "a till order leaked into the QR report")

	def test_the_outcome_filter_narrows_the_rows(self):
		waiting = self._scan()
		accepted = self._scan()
		pos.accept_guest_order(accepted)

		_c, rows, _m, _ch, _s = self._run(outcome="Awaiting Approval")

		self.assertIsNotNone(self._row(rows, waiting))
		self.assertIsNone(self._row(rows, accepted))

	def test_the_chart_counts_orders_per_day(self):
		self._scan()

		_c, _rows, _m, chart, _s = self._run()

		self.assertIsNotNone(chart)
		self.assertEqual(chart["type"], "bar")
		self.assertTrue(chart["data"]["labels"])
		self.assertEqual(len(chart["data"]["datasets"]), 2)

	def test_each_row_offers_the_actions_its_state_allows(self):
		"""The .js draws buttons from these flags, so they are the contract."""
		waiting = self._scan()
		accepted = self._scan()
		pos.accept_guest_order(accepted)

		_c, rows, _m, _ch, _s = self._run()

		pending = self._row(rows, waiting)
		self.assertEqual(pending["can_approve"], 1, "a waiting order offered no Accept")
		self.assertEqual(pending["can_settle"], 0, "a draft cannot be paid")

		live = self._row(rows, accepted)
		self.assertEqual(live["can_approve"], 0, "an accepted order still offered Accept")
		self.assertEqual(live["can_settle"], 1, "an unpaid accepted order offered no Pay")

	def test_a_resolved_order_offers_neither_accept_nor_pay(self):
		order = self._scan()
		pos.reject_guest_order(order, reason="No")

		_c, rows, _m, _ch, _s = self._run()

		row = self._row(rows, order)
		self.assertEqual(row["can_approve"], 0)
		self.assertEqual(row["can_settle"], 0)

	def test_the_report_rejects_a_missing_outlet(self):
		with self.assertRaises(frappe.ValidationError):
			rms_qr_orders.execute({"from_date": nowdate(), "to_date": nowdate()})

	def test_the_report_rejects_a_backwards_date_range(self):
		with self.assertRaises(frappe.ValidationError):
			rms_qr_orders.execute({"outlet": self.outlet, "from_date": nowdate(), "to_date": "2020-01-01"})
