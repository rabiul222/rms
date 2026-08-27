# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Guest loyalty at the till — FR-11.

RMS owns no loyalty accounting; ERPNext does. So these tests deliberately assert on
*ERPNext's* artefacts — ``Loyalty Point Entry`` rows and the Sales Invoice fields — rather
than on RMS bookkeeping. If a future change made RMS keep its own tally, these tests would
still pass while the two ledgers silently diverged, which is exactly the failure to avoid.

The dev site commits invoices, so balances accumulate across runs. Every assertion is
therefore a *delta* or an invariant, never an absolute point count.
"""

import frappe
from frappe.tests.utils import FrappeTestCase
from frappe.utils import cint, flt

from rms.api import loyalty, pos
from rms.tests.fixtures import (
	BEER,
	BURGER,
	close_open_shifts,
	ensure_loyalty_customer,
	ensure_loyalty_program,
	ensure_outlet,
	get_company,
	grant_loyalty_points,
	open_test_shift,
)


def points_balance(customer, company):
	return cint(loyalty.get_customer_loyalty(customer, company).get("loyalty_points"))


class TestRMSLoyalty(FrappeTestCase):
	@classmethod
	def setUpClass(cls):
		super().setUpClass()
		cls.outlet = ensure_outlet()
		cls.company = get_company()
		cls.program = ensure_loyalty_program(cls.company)
		cls.customer = ensure_loyalty_customer(cls.company)
		frappe.db.commit()

	def setUp(self):
		close_open_shifts(self.outlet)
		self.shift = open_test_shift(self.outlet)

	def tearDown(self):
		close_open_shifts(self.outlet)

	# ------------------------------------------------------------- helpers ---

	def _payload(self, **overrides):
		payload = {
			"outlet": self.outlet,
			"order_type": "Counter",
			"shift_session": self.shift.name,
			"items": [
				{"item_code": BURGER, "qty": 1, "rate": 200, "course": "Main Course"},
				{"item_code": BEER, "qty": 1, "rate": 100, "course": "Beverage"},
			],
		}
		payload.update(overrides)
		return payload

	def _place(self, **overrides):
		result = pos.submit_pos_order(self._payload(**overrides))
		return frappe.get_doc("RMS Order", result["order_id"])

	# --------------------------------------------------------------- lookup ---

	def test_guest_without_a_card_is_not_an_error(self):
		"""A walk-in must not raise; ERPNext's own helper does."""
		walk_in = loyalty.get_customer_loyalty(None, self.company)
		self.assertFalse(walk_in["enrolled"])

	def test_enrolled_guest_reports_balance_and_worth(self):
		grant_loyalty_points(self.customer, self.company, 50)
		balance = loyalty.get_customer_loyalty(self.customer, self.company)

		self.assertTrue(balance["enrolled"])
		self.assertEqual(balance["loyalty_program"], self.program)
		self.assertGreaterEqual(balance["loyalty_points"], 50)
		self.assertAlmostEqual(
			balance["points_value"],
			balance["loyalty_points"] * balance["conversion_factor"],
		)

	def test_redeemable_points_are_capped_by_the_bill(self):
		"""ERPNext rejects redeeming more than the total, so the POS must not offer it."""
		grant_loyalty_points(self.customer, self.company, 10_000)
		balance = loyalty.get_customer_loyalty(self.customer, self.company, payable=120)

		self.assertLess(balance["max_redeemable_points"], balance["loyalty_points"])
		self.assertLessEqual(balance["max_redeemable_points"] * balance["conversion_factor"] - 120, 0.01)

	# --------------------------------------------------------------- accrual ---

	def test_paying_with_a_card_earns_points(self):
		"""The gap this closes: ERPNext only accrues if `loyalty_program` is on the invoice,
		and nothing server-side sets it — stock ERPNext fills it in from client script."""
		before = points_balance(self.customer, self.company)

		order = self._place(customer=self.customer)
		pos.settle_order(
			order.name,
			[{"mode_of_payment": "Cash", "amount": order.get_total_payable()}],
		)

		order.reload()
		self.assertEqual(order.loyalty_program, self.program)
		self.assertEqual(
			frappe.db.get_value("Sales Invoice", order.sales_invoice, "loyalty_program"),
			self.program,
		)
		self.assertGreater(points_balance(self.customer, self.company), before)

	def test_walk_in_order_earns_nothing_and_still_settles(self):
		order = self._place()
		pos.settle_order(
			order.name,
			[{"mode_of_payment": "Cash", "amount": order.get_total_payable()}],
		)

		order.reload()
		self.assertEqual(order.status, "Paid")
		self.assertFalse(order.loyalty_program)

	# ------------------------------------------------------------ redemption ---

	def test_redeeming_points_reduces_cash_owed_but_not_revenue(self):
		"""Points are a tender, not a discount.

		If they reduced ``grand_total`` instead, food-cost and menu-engineering reporting
		would read the sale as cheaper than it was.
		"""
		grant_loyalty_points(self.customer, self.company, 100)

		order = self._place(customer=self.customer)
		order.calculate_totals()
		gross = flt(order.grand_total)

		pos.settle_order(
			order.name,
			[{"mode_of_payment": "Cash", "amount": gross - 100}],
			redeem_points=100,
		)

		order.reload()
		self.assertEqual(order.loyalty_points_redeemed, 100)
		self.assertAlmostEqual(flt(order.loyalty_amount), 100.0)
		self.assertAlmostEqual(flt(order.grand_total), gross)
		self.assertAlmostEqual(order.get_total_payable(), gross - 100)

		invoice = frappe.get_doc("Sales Invoice", order.sales_invoice)
		self.assertTrue(invoice.redeem_loyalty_points)
		self.assertEqual(invoice.loyalty_points, 100)
		self.assertAlmostEqual(flt(invoice.grand_total), gross)

	def test_redeeming_more_points_than_held_is_rejected(self):
		balance = points_balance(self.customer, self.company)
		order = self._place(customer=self.customer)

		with self.assertRaises(frappe.ValidationError):
			pos.settle_order(
				order.name,
				[{"mode_of_payment": "Cash", "amount": 1}],
				redeem_points=balance + 5_000,
			)

	def test_redeeming_more_than_the_bill_is_rejected(self):
		"""Caught here rather than by ERPNext at submit, which would fail mid-payment."""
		grant_loyalty_points(self.customer, self.company, 10_000)
		order = self._place(customer=self.customer)
		order.calculate_totals()

		with self.assertRaises(frappe.ValidationError):
			pos.settle_order(
				order.name,
				[{"mode_of_payment": "Cash", "amount": 1}],
				redeem_points=cint(flt(order.grand_total)) + 500,
			)

	def test_unenrolled_guest_cannot_redeem(self):
		order = self._place()

		with self.assertRaises(frappe.ValidationError):
			pos.settle_order(
				order.name,
				[{"mode_of_payment": "Cash", "amount": 1}],
				redeem_points=10,
			)
