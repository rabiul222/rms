# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Staff clock-in, tip pooling and prime cost — FR-10, FR-15-002."""

import frappe
from frappe.tests.utils import FrappeTestCase
from frappe.utils import add_to_date, flt, now_datetime, nowdate

from rms.api import pos
from rms.api import staff as staff_api
from rms.tests.fixtures import BURGER, close_open_shifts, ensure_outlet, open_test_shift

USERS = ["_rms_server@example.com", "_rms_chef@example.com", "_rms_host@example.com"]


def ensure_user(email):
	if not frappe.db.exists("User", email):
		frappe.get_doc(
			{
				"doctype": "User",
				"email": email,
				"first_name": email.split("@")[0],
				"send_welcome_email": 0,
				"enabled": 1,
			}
		).insert(ignore_permissions=True)
	return email


class TestRMSStaff(FrappeTestCase):
	@classmethod
	def setUpClass(cls):
		super().setUpClass()
		cls.outlet = ensure_outlet()
		for email in USERS:
			ensure_user(email)
		frappe.db.commit()

	def setUp(self):
		self._clear()

	def tearDown(self):
		self._clear()

	def _clear(self):
		for dt in ("RMS Tip Pool", "RMS Staff Shift"):
			for name in frappe.get_all(dt, filters={"outlet": self.outlet}, pluck="name"):
				frappe.delete_doc(dt, name, force=True, ignore_permissions=True)

	def _worked(self, user, hours, role="Server", rate=100):
		"""A completed shift ending now, having started `hours` ago."""
		end = now_datetime()
		doc = frappe.get_doc(
			{
				"doctype": "RMS Staff Shift",
				"outlet": self.outlet,
				"user": user,
				"staff_role": role,
				"hourly_rate": rate,
				"clock_in": add_to_date(end, hours=-hours),
				"clock_out": end,
			}
		)
		doc.flags.ignore_permissions = True
		doc.insert()
		return doc

	# ------------------------------------------------------------ clocking ---

	def test_clock_in_then_out_computes_hours_and_cost(self):
		started = staff_api.clock_in(self.outlet, staff_role="Chef", hourly_rate=120)
		shift = frappe.get_doc("RMS Staff Shift", started["shift"])

		self.assertEqual(shift.status, "Clocked In")
		self.assertEqual(flt(shift.hours_worked), 0.0)

		# Rewind the clock-in so a measurable span elapses.
		shift.db_set("clock_in", add_to_date(now_datetime(), hours=-3))

		out = staff_api.clock_out(outlet=self.outlet)
		self.assertAlmostEqual(out["hours_worked"], 3.0, places=1)
		self.assertAlmostEqual(out["labour_cost"], 360.0, places=0)
		self.assertEqual(frappe.db.get_value("RMS Staff Shift", started["shift"], "status"), "Clocked Out")

	def test_double_clock_in_is_rejected(self):
		staff_api.clock_in(self.outlet)

		with self.assertRaises(frappe.ValidationError):
			staff_api.clock_in(self.outlet)

	def test_clock_out_without_being_on_duty_is_rejected(self):
		with self.assertRaises(frappe.ValidationError):
			staff_api.clock_out(outlet=self.outlet)

	def test_completed_shift_can_be_backfilled_while_someone_is_on_duty(self):
		staff_api.clock_in(self.outlet)
		# A historical record must not be blocked by today's open shift.
		self._worked(frappe.session.user, hours=5)

		self.assertEqual(
			frappe.db.count("RMS Staff Shift", {"outlet": self.outlet, "user": frappe.session.user}),
			2,
		)

	def test_on_duty_list_and_my_status(self):
		staff_api.clock_in(self.outlet, staff_role="Host")

		on_duty = staff_api.get_on_duty(self.outlet)
		self.assertEqual(len(on_duty), 1)
		self.assertEqual(on_duty[0]["staff_role"], "Host")

		self.assertTrue(staff_api.get_my_status(self.outlet)["clocked_in"])
		staff_api.clock_out(outlet=self.outlet)
		self.assertFalse(staff_api.get_my_status(self.outlet)["clocked_in"])

	def test_clock_out_before_clock_in_is_rejected(self):
		shift = staff_api.clock_in(self.outlet)
		doc = frappe.get_doc("RMS Staff Shift", shift["shift"])
		doc.clock_out = add_to_date(doc.clock_in, hours=-1)

		with self.assertRaises(frappe.ValidationError):
			doc.save()

	# ---------------------------------------------------------------- tips ---

	def _pool(self, method="Hours Worked", tips=300):
		"""Seed tips on a settled order, then pool the window they fall in."""
		close_open_shifts(self.outlet)
		pos_shift = open_test_shift(self.outlet)

		result = pos.submit_pos_order(
			{
				"outlet": self.outlet,
				"order_type": "Counter",
				"shift_session": pos_shift.name,
				"items": [{"item_code": BURGER, "qty": 1, "rate": 200, "course": "Main Course"}],
			}
		)
		pos.settle_order(
			result["order_id"],
			[{"mode_of_payment": "Cash", "amount": 200 + tips}],
			tip_amount=tips,
		)

		now = now_datetime()
		return staff_api.create_tip_pool(
			self.outlet,
			add_to_date(now, hours=-12),
			add_to_date(now, hours=1),
			distribution_method=method,
		)

	def test_tip_is_not_revenue_but_must_be_tendered(self):
		close_open_shifts(self.outlet)
		pos_shift = open_test_shift(self.outlet)

		result = pos.submit_pos_order(
			{
				"outlet": self.outlet,
				"order_type": "Counter",
				"shift_session": pos_shift.name,
				"items": [{"item_code": BURGER, "qty": 1, "rate": 200, "course": "Main Course"}],
			}
		)

		# Paying only the food total while claiming a tip must fail.
		with self.assertRaises(frappe.ValidationError):
			pos.settle_order(
				result["order_id"],
				[{"mode_of_payment": "Cash", "amount": 200}],
				tip_amount=50,
			)

		pos.settle_order(
			result["order_id"],
			[{"mode_of_payment": "Cash", "amount": 250}],
			tip_amount=50,
		)

		order = frappe.get_doc("RMS Order", result["order_id"])
		self.assertEqual(flt(order.tip_amount), 50.0)
		# The tip stays out of revenue.
		self.assertEqual(flt(order.grand_total), 200.0)
		self.assertEqual(flt(order.change_amount), 0.0)

	def test_tips_split_by_hours_worked(self):
		self._worked(USERS[0], hours=4)
		self._worked(USERS[1], hours=2)

		pool = self._pool(method="Hours Worked", tips=300)
		by_user = {e["user"]: e["tip_amount"] for e in pool["entries"]}
		total = pool["collected_tips"]

		self.assertGreaterEqual(total, 300.0)
		self.assertAlmostEqual(by_user[USERS[0]], total * 4 / 6, places=1)
		self.assertAlmostEqual(by_user[USERS[1]], total * 2 / 6, places=1)
		# Nothing may leak out of the pool.
		self.assertAlmostEqual(pool["total_distributed"], total, places=2)

	def test_tips_split_equally(self):
		self._worked(USERS[0], hours=8)
		self._worked(USERS[1], hours=1)

		pool = self._pool(method="Equal Split", tips=300)
		amounts = [e["tip_amount"] for e in pool["entries"]]
		total = pool["collected_tips"]

		self.assertEqual(len(amounts), 2)
		# Hours are wildly different (8 vs 1) yet the split must be even.
		self.assertAlmostEqual(amounts[0], amounts[1], places=2)
		self.assertAlmostEqual(sum(amounts), total, places=2)

	def test_tips_split_by_role_points(self):
		self._worked(USERS[0], hours=1, role="Server")  # 10 points
		self._worked(USERS[1], hours=1, role="Kitchen")  # 3 points

		pool = self._pool(method="Role Points", tips=260)
		by_user = {e["user"]: e["tip_amount"] for e in pool["entries"]}
		total = pool["collected_tips"]

		# Equal hours, but a Server (10 points) outranks Kitchen (3).
		self.assertAlmostEqual(by_user[USERS[0]], total * 10 / 13, places=1)
		self.assertAlmostEqual(by_user[USERS[1]], total * 3 / 13, places=1)

	def test_rounding_remainder_is_not_lost(self):
		for user in USERS:
			self._worked(user, hours=1)

		# An even split across 3 rarely divides cleanly; the pool must still add up.
		pool = self._pool(method="Equal Split", tips=100)
		self.assertEqual(len(pool["entries"]), 3)
		self.assertAlmostEqual(pool["total_distributed"], pool["collected_tips"], places=2)

	def test_distribute_writes_shares_and_locks_the_pool(self):
		shift = self._worked(USERS[0], hours=4)
		pool = self._pool(tips=300)

		out = staff_api.distribute_tip_pool(pool["pool"])
		self.assertEqual(out["pool_status"], "Distributed")
		# Sole person on the floor, so they take the whole pool.
		self.assertAlmostEqual(
			flt(frappe.db.get_value("RMS Staff Shift", shift.name, "tip_share")),
			flt(out["collected_tips"]),
			places=2,
		)

		with self.assertRaises(frappe.ValidationError):
			staff_api.distribute_tip_pool(pool["pool"])

	def test_pool_with_nobody_on_the_floor_cannot_distribute(self):
		pool = self._pool(tips=200)
		self.assertEqual(pool["entries"], [])

		with self.assertRaises(frappe.ValidationError):
			staff_api.distribute_tip_pool(pool["pool"])

	# ---------------------------------------------------------- prime cost ---

	def test_prime_cost_combines_food_and_labour(self):
		self._worked(USERS[0], hours=4, rate=100)  # 400 labour

		close_open_shifts(self.outlet)
		pos_shift = open_test_shift(self.outlet)
		result = pos.submit_pos_order(
			{
				"outlet": self.outlet,
				"order_type": "Counter",
				"shift_session": pos_shift.name,
				"items": [{"item_code": BURGER, "qty": 5, "rate": 200, "course": "Main Course"}],
			}
		)
		pos.settle_order(result["order_id"], [{"mode_of_payment": "Cash", "amount": 1000}])

		out = staff_api.get_prime_cost(self.outlet, nowdate(), nowdate())

		self.assertGreaterEqual(flt(out["revenue"]), 1000.0)
		self.assertGreaterEqual(flt(out["labour_cost"]), 400.0)
		self.assertAlmostEqual(
			flt(out["prime_cost"]),
			flt(out["food_cost"]) + flt(out["labour_cost"]),
			places=2,
		)
		self.assertAlmostEqual(
			flt(out["prime_cost_percentage"]),
			flt(out["prime_cost"]) / flt(out["revenue"]) * 100,
			places=4,
		)
		self.assertIsNotNone(out["is_healthy"])

	def test_labour_summary_groups_by_person(self):
		self._worked(USERS[0], hours=4)
		self._worked(USERS[1], hours=2)

		rows = staff_api.get_labour_summary(self.outlet)
		by_user = {r["user"]: r for r in rows}

		self.assertAlmostEqual(flt(by_user[USERS[0]]["hours"]), 4.0, places=1)
		self.assertAlmostEqual(flt(by_user[USERS[1]]["hours"]), 2.0, places=1)
