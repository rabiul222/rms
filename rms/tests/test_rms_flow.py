# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""End-to-end coverage of the Odoo-parity core: shift -> order -> KDS -> invoice."""

import frappe
from frappe.tests.utils import FrappeTestCase

from rms.api import kds, pos
from rms.api import shift as shift_api
from rms.api import table as table_api
from rms.rms.doctype.rms_kds_station.rms_kds_station import (
	clear_station_routing_cache,
	resolve_station_for_item,
)
from rms.tests.fixtures import (
	BAR_GROUP,
	BEER,
	BURGER,
	CHEESE,
	close_open_shifts,
	ensure_outlet,
	open_test_shift,
)


class TestRMSFlow(FrappeTestCase):
	@classmethod
	def setUpClass(cls):
		super().setUpClass()
		cls.outlet = ensure_outlet()
		clear_station_routing_cache(cls.outlet)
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

	def _order_payload(self, **overrides):
		payload = {
			"outlet": self.outlet,
			"order_type": "Dine-In",
			"table": self._table(),
			"shift_session": self.shift.name,
			"items": [
				{"item_code": BURGER, "qty": 2, "rate": 200, "course": "Main Course"},
				{"item_code": BEER, "qty": 1, "rate": 150, "course": "Beverage"},
			],
		}
		payload.update(overrides)
		return payload

	# --------------------------------------------------------------- totals ---

	def test_order_totals_include_modifiers(self):
		payload = self._order_payload()
		payload["items"][0]["modifiers"] = [{"modifier_item": CHEESE, "qty": 2, "rate": 50}]

		order = pos.build_order(payload)
		order.insert()

		burger = order.items[0]
		self.assertEqual(burger.amount, 400)
		self.assertEqual(burger.modifier_amount, 100)
		self.assertEqual(burger.net_amount, 500)

		# 2 burgers @200 + 2 cheese @50 + 1 beer @150
		self.assertEqual(order.net_total, 650)
		self.assertEqual(order.grand_total, 650)
		self.assertEqual(order.total_qty, 3)

	def test_modifier_bound_to_wrong_row_is_rejected(self):
		payload = self._order_payload()
		order = pos.build_order(payload)
		order.append(
			"item_modifiers",
			{"item_row_idx": 99, "modifier_item": CHEESE, "qty": 1, "rate": 50},
		)

		with self.assertRaises(frappe.ValidationError):
			order.insert()

	def test_service_charge_applied(self):
		frappe.db.set_value(
			"RMS Restaurant Outlet",
			self.outlet,
			{"apply_service_charge": 1, "service_charge_percentage": 10},
		)
		frappe.clear_cache(doctype="RMS Restaurant Outlet")

		try:
			order = pos.build_order(self._order_payload())
			order.insert()
			self.assertEqual(order.net_total, 550)
			self.assertEqual(order.service_charge_amount, 55)
			self.assertEqual(order.grand_total, 605)
		finally:
			frappe.db.set_value(
				"RMS Restaurant Outlet",
				self.outlet,
				{"apply_service_charge": 0, "service_charge_percentage": 0},
			)
			frappe.clear_cache(doctype="RMS Restaurant Outlet")

	# -------------------------------------------------------------- routing ---

	def test_items_route_to_their_station(self):
		self.assertEqual(resolve_station_for_item(self.outlet, BURGER), f"{self.outlet} - Kitchen")
		self.assertEqual(resolve_station_for_item(self.outlet, BEER), f"{self.outlet} - Bar")

	def test_unrouted_item_falls_back_to_default_station(self):
		orphan = "_RMS Test Orphan Item"
		if not frappe.db.exists("Item", orphan):
			frappe.get_doc(
				{
					"doctype": "Item",
					"item_code": orphan,
					"item_name": orphan,
					"item_group": "All Item Groups",
					"stock_uom": "Nos",
					"is_stock_item": 0,
					"is_sales_item": 1,
					"standard_rate": 10,
				}
			).insert(ignore_permissions=True)

		# Kitchen is the outlet's is_default station.
		self.assertEqual(resolve_station_for_item(self.outlet, orphan), f"{self.outlet} - Kitchen")

	def test_submit_creates_one_ticket_per_station_and_course(self):
		result = pos.submit_pos_order(self._order_payload())

		tickets = frappe.get_all(
			"RMS KDS Ticket",
			filters={"order": result["order_id"]},
			fields=["name", "station", "course", "status"],
		)
		self.assertEqual(len(tickets), 2)
		self.assertEqual({t.station for t in tickets}, {f"{self.outlet} - Kitchen", f"{self.outlet} - Bar"})
		self.assertEqual({t.course for t in tickets}, {"Main Course", "Beverage"})

	def test_held_course_is_not_fired(self):
		payload = self._order_payload()
		payload["items"][1]["course"] = "Held"

		result = pos.submit_pos_order(payload)
		tickets = frappe.get_all("RMS KDS Ticket", filters={"order": result["order_id"]})
		self.assertEqual(len(tickets), 1)

	# ---------------------------------------------------------- table state ---

	def test_submit_occupies_table(self):
		table = self._table()
		result = pos.submit_pos_order(self._order_payload(table=table))

		state = frappe.db.get_value(
			"RMS Dining Table", table, ["status", "current_active_order"], as_dict=True
		)
		self.assertEqual(state.status, "Occupied")
		self.assertEqual(state.current_active_order, result["order_id"])

	def test_transfer_moves_order_and_frees_source(self):
		source, target = self._table("T1"), self._table("T2")
		result = pos.submit_pos_order(self._order_payload(table=source))

		table_api.transfer_table(result["order_id"], target)

		self.assertEqual(frappe.db.get_value("RMS Dining Table", source, "status"), "Dirty")
		self.assertEqual(
			frappe.db.get_value("RMS Dining Table", target, "current_active_order"),
			result["order_id"],
		)
		self.assertEqual(frappe.db.get_value("RMS Order", result["order_id"], "dining_table"), target)

	def test_takeaway_order_holds_no_table(self):
		order = pos.build_order(self._order_payload(order_type="Takeaway", table=self._table()))
		order.insert()
		self.assertIsNone(order.dining_table)

	# ------------------------------------------------------------ kds moves ---

	def test_ticket_status_transitions_and_rejects_illegal_moves(self):
		result = pos.submit_pos_order(self._order_payload())
		ticket = frappe.get_all("RMS KDS Ticket", filters={"order": result["order_id"]}, limit=1)[0].name

		kds.update_item_status(ticket, "Preparing")
		self.assertEqual(frappe.db.get_value("RMS KDS Ticket", ticket, "status"), "Preparing")
		self.assertTrue(frappe.db.get_value("RMS KDS Ticket", ticket, "started_at"))

		kds.bump_ticket(ticket)
		self.assertEqual(frappe.db.get_value("RMS KDS Ticket", ticket, "status"), "Bumped")

		with self.assertRaises(frappe.ValidationError):
			kds.update_item_status(ticket, "Preparing")

	def test_active_tickets_excludes_bumped(self):
		result = pos.submit_pos_order(self._order_payload())
		tickets = [t.name for t in frappe.get_all("RMS KDS Ticket", filters={"order": result["order_id"]})]
		kds.bump_ticket(tickets[0])

		live = kds.get_active_tickets(self.outlet)
		self.assertNotIn(tickets[0], [t["name"] for t in live])

	# ---------------------------------------------------------- idempotency ---

	def test_replayed_order_does_not_duplicate(self):
		payload = self._order_payload(idempotency_key="rms-test-key-001")

		first = pos.submit_pos_order(payload)
		second = pos.submit_pos_order(payload)

		self.assertEqual(first["order_id"], second["order_id"])
		self.assertTrue(second["duplicate"])
		self.assertEqual(frappe.db.count("RMS Order", {"idempotency_key": "rms-test-key-001"}), 1)

	def test_offline_batch_survives_a_bad_payload(self):
		good = self._order_payload(idempotency_key="rms-test-batch-ok")
		bad = self._order_payload(idempotency_key="rms-test-batch-bad")
		bad["items"] = [{"item_code": "_RMS Nonexistent Item", "qty": 1, "rate": 10}]

		out = pos.sync_offline_orders([good, bad])["synced"]

		by_key = {row["idempotency_key"]: row for row in out}
		self.assertEqual(by_key["rms-test-batch-ok"]["status"], "success")
		self.assertEqual(by_key["rms-test-batch-bad"]["status"], "error")

	# -------------------------------------------------------------- payment ---

	def test_settle_posts_sales_invoice_and_frees_table(self):
		table = self._table()
		result = pos.submit_pos_order(self._order_payload(table=table))

		settled = pos.settle_order(result["order_id"], [{"mode_of_payment": "Cash", "amount": 550}])

		self.assertTrue(settled["invoice_id"])
		invoice = frappe.get_doc("Sales Invoice", settled["invoice_id"])
		self.assertEqual(invoice.rms_order, result["order_id"])
		self.assertEqual(invoice.docstatus, 1)

		order = frappe.get_doc("RMS Order", result["order_id"])
		self.assertEqual(order.status, "Paid")
		self.assertEqual(frappe.db.get_value("RMS Dining Table", table, "status"), "Dirty")

	# ---------------------------------------------------------- live orders ---

	def test_active_orders_lists_open_work_with_table_and_age(self):
		table = self._table()
		result = pos.submit_pos_order(self._order_payload(table=table))

		rows = pos.get_active_orders(self.outlet)
		row = next((r for r in rows if r.name == result["order_id"]), None)

		self.assertIsNotNone(row, "a freshly fired order must appear on the POS strip")
		self.assertEqual(row.table_number, "T1")
		self.assertEqual(row.total_qty, 3)
		# Ages are computed server-side precisely so a terminal with a wrong clock
		# cannot report every ticket as fresh.
		self.assertGreaterEqual(row.age_minutes, 0)

	def test_active_orders_drops_settled_ones(self):
		result = pos.submit_pos_order(self._order_payload())
		pos.settle_order(result["order_id"], [{"mode_of_payment": "Cash", "amount": 550}])

		names = [r.name for r in pos.get_active_orders(self.outlet)]
		self.assertNotIn(result["order_id"], names)

	def test_active_orders_are_scoped_to_the_outlet(self):
		pos.submit_pos_order(self._order_payload())

		rows = pos.get_active_orders(self.outlet)
		self.assertTrue(rows)
		# Whitelisted methods run with the session user's permissions only if the query
		# says so; an unfiltered strip would leak another site's covers onto this till.
		for row in rows:
			self.assertEqual(frappe.db.get_value("RMS Order", row.name, "outlet"), self.outlet)

	def test_underpayment_is_rejected(self):
		result = pos.submit_pos_order(self._order_payload())

		with self.assertRaises(frappe.ValidationError):
			pos.settle_order(result["order_id"], [{"mode_of_payment": "Cash", "amount": 10}])

	def test_double_settlement_is_rejected(self):
		result = pos.submit_pos_order(self._order_payload())
		pos.settle_order(result["order_id"], [{"mode_of_payment": "Cash", "amount": 550}])

		with self.assertRaises(frappe.ValidationError):
			pos.settle_order(result["order_id"], [{"mode_of_payment": "Cash", "amount": 550}])

	# ---------------------------------------------------------------- shift ---

	def test_second_open_shift_is_blocked(self):
		with self.assertRaises(frappe.ValidationError):
			open_test_shift(self.outlet)

	def test_close_blocked_while_orders_unsettled(self):
		pos.submit_pos_order(self._order_payload())

		with self.assertRaises(frappe.ValidationError):
			shift_api.close_shift(self.shift.name, counted_cash=1000)

	def test_close_computes_cash_variance(self):
		result = pos.submit_pos_order(self._order_payload())
		pos.settle_order(result["order_id"], [{"mode_of_payment": "Cash", "amount": 550}])

		# Opening float 1000 + 550 cash sales = 1550 expected; count 1540 => 10 short.
		report = shift_api.close_shift(self.shift.name, counted_cash=1540, payment_counts={"Cash": 550})

		self.assertEqual(report["expected_cash"], 1550)
		self.assertEqual(report["cash_variance"], -10)
		self.assertTrue(report["is_locked"])
		self.assertEqual(report["total_sales"], 550)

	# ------------------------------------------------------------ print out ---

	def test_thermal_receipt_renders(self):
		"""Jinja errors in a print format only surface at render time."""
		payload = self._order_payload()
		payload["items"][0]["modifiers"] = [{"modifier_item": CHEESE, "qty": 2, "rate": 50}]
		payload["items"][0]["special_instructions"] = "No onions"

		result = pos.submit_pos_order(payload)
		pos.settle_order(result["order_id"], [{"mode_of_payment": "Cash", "amount": 650}])

		html = frappe.get_print("RMS Order", result["order_id"], "RMS Thermal Receipt")

		self.assertIn(BURGER, html)
		self.assertIn(CHEESE, html)  # modifier line
		self.assertIn("No onions", html)  # special instruction line
		self.assertIn("Cash", html)  # tender line
		self.assertIn(self.outlet, html)  # outlet header
		self.assertIn("650", html.replace(",", ""))  # grand total

	def test_thermal_receipt_omits_voided_lines(self):
		result = pos.submit_pos_order(self._order_payload())
		order = frappe.get_doc("RMS Order", result["order_id"])
		beer_row = next(i for i in order.items if i.item_code == BEER)

		frappe.set_user("Administrator")
		pos.void_order_item(order.name, beer_row.name, "Out of stock")

		html = frappe.get_print("RMS Order", order.name, "RMS Thermal Receipt")
		self.assertIn(BURGER, html)
		self.assertNotIn(BEER, html)

	def test_kitchen_ticket_renders(self):
		payload = self._order_payload()
		payload["items"][0]["modifiers"] = [{"modifier_item": CHEESE, "qty": 1, "rate": 50}]
		payload["items"][0]["special_instructions"] = "Well done"

		result = pos.submit_pos_order(payload)
		ticket = frappe.get_all(
			"RMS KDS Ticket",
			filters={"order": result["order_id"], "station": f"{self.outlet} - Kitchen"},
			limit=1,
		)[0].name

		html = frappe.get_print("RMS KDS Ticket", ticket, "RMS Kitchen Ticket")

		self.assertIn("Kitchen", html)  # station heading
		self.assertIn(BURGER, html)
		self.assertIn(CHEESE, html)  # modifier_summary
		self.assertIn("Well done", html)
		self.assertNotIn("200.00", html)  # kitchen chits carry no prices

	# ---------------------------------------------------------------- tenders ---

	def test_pos_only_offers_tenders_that_can_post(self):
		"""Found by the browser test: the POS defaulted payment onto the first mode
		in the list, which was an unconfigured `Cheque`. ERPNext then rejected the
		invoice at submit, after the guest had already handed over money."""
		company = frappe.db.get_value("RMS Restaurant Outlet", self.outlet, "company")
		modes = pos.get_modes_of_payment(company)

		self.assertTrue(modes, "no usable tender for the test company")

		# Every offered tender must have an account, or settlement cannot post.
		for mode in modes:
			self.assertTrue(
				mode["default_account"],
				f"{mode['name']} was offered without a default account",
			)

		# Cash sorts first so the POS can safely pre-fill it.
		self.assertEqual(modes[0]["type"], "Cash")

	def test_unconfigured_mode_is_withheld_from_the_pos(self):
		company = frappe.db.get_value("RMS Restaurant Outlet", self.outlet, "company")
		offered = {m["name"] for m in pos.get_modes_of_payment(company)}

		unconfigured = frappe.db.sql(
			"""
			SELECT mop.name FROM `tabMode of Payment` mop
			WHERE mop.enabled = 1
			  AND NOT EXISTS (
				SELECT 1 FROM `tabMode of Payment Account` mopa
				WHERE mopa.parent = mop.name AND mopa.company = %(company)s
				  AND IFNULL(mopa.default_account, '') != ''
			  )
			""",
			{"company": company},
			pluck=True,
		)

		for mode in unconfigured:
			self.assertNotIn(mode, offered)

	def test_init_data_carries_only_usable_tenders(self):
		data = pos.get_pos_init_data(self.outlet)

		self.assertTrue(data["modes_of_payment"])
		for mode in data["modes_of_payment"]:
			self.assertTrue(mode.get("default_account"))

	# ---------------------------------------------------------------- cancel ---

	def test_cancelling_an_order_persists_the_cancelled_status(self):
		"""Regression: `on_cancel` runs after `db_update`, so a bare assignment is lost.

		Cancelling skips `validate` entirely — and `set_status` lives there — so before the
		fix a cancelled order stayed at its live status in the database while `docstatus`
		read 2. Everything that filters on `status` rather than `docstatus` then kept
		counting it: the orders board, the live-order count, the sales reports.

		Asserted by re-reading the row rather than the in-memory document, because the
		in-memory copy carries the assignment whether or not it was ever written.
		"""
		result = pos.submit_pos_order(self._order_payload())
		order = frappe.get_doc("RMS Order", result["order_id"])
		order.cancel()

		self.assertEqual(frappe.db.get_value("RMS Order", order.name, "docstatus"), 2)
		self.assertEqual(frappe.db.get_value("RMS Order", order.name, "status"), "Cancelled")

	def test_cancelling_a_shift_persists_the_cancelled_status(self):
		"""Same defect on the shift, where it also blocks the user's next shift.

		`validate_no_other_open_session` looks for `status = "Open"`, so a cancelled shift
		that never got its status written keeps refusing to let the same cashier open
		another one.
		"""
		# setUp already opened one for this user, and a second open shift at the same outlet
		# is refused — which is the very guard this defect used to poison.
		close_open_shifts(self.outlet)
		shift = open_test_shift(self.outlet)
		shift.cancel()

		self.assertEqual(frappe.db.get_value("RMS POS Shift Session", shift.name, "status"), "Cancelled")
