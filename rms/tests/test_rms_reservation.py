# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Reservations and waitlist — FR-06, BP-04, EC-07, EC-08."""

import frappe
from frappe.tests.utils import FrappeTestCase
from frappe.utils import add_to_date, now_datetime

from rms.api import reservation as res_api
from rms.rms.doctype.rms_reservation.rms_reservation import release_no_shows
from rms.tests.fixtures import ensure_outlet


class TestRMSReservation(FrappeTestCase):
	@classmethod
	def setUpClass(cls):
		super().setUpClass()
		cls.outlet = ensure_outlet()
		frappe.db.commit()

	def setUp(self):
		self._clear()
		self.t1 = self._reset_table("T1")
		self.t2 = self._reset_table("T2")

	def tearDown(self):
		self._clear()

	# -------------------------------------------------------------- helpers ---

	def _clear(self):
		for dt in ("RMS Reservation", "RMS Waitlist"):
			for name in frappe.get_all(dt, filters={"outlet": self.outlet}, pluck="name"):
				frappe.delete_doc(dt, name, force=True, ignore_permissions=True)

	def _reset_table(self, number):
		name = f"{self.outlet} - {number}"
		frappe.db.set_value(
			"RMS Dining Table",
			name,
			{"status": "Available", "current_active_order": None, "occupied_since": None},
		)
		return name

	def _book(self, when=None, table=None, party_size=2, **kw):
		return res_api.create_reservation(
			outlet=self.outlet,
			guest_name=kw.pop("guest_name", "Test Guest"),
			contact_mobile="0170000000",
			reservation_datetime=when or add_to_date(now_datetime(), hours=2),
			party_size=party_size,
			table=table or self.t1,
			**kw,
		)

	# --------------------------------------------------------- availability ---

	def test_availability_lists_free_tables(self):
		out = res_api.get_availability(self.outlet, add_to_date(now_datetime(), hours=3), 90, 2)

		self.assertTrue(out["has_availability"])
		self.assertEqual({self.t1, self.t2}, {t["name"] for t in out["available"]})

	def test_availability_excludes_too_small_tables(self):
		out = res_api.get_availability(self.outlet, add_to_date(now_datetime(), hours=3), 90, party_size=99)

		self.assertFalse(out["has_availability"])
		self.assertEqual(len(out["too_small"]), 2)

	def test_booked_table_drops_out_of_availability(self):
		when = add_to_date(now_datetime(), hours=3)
		self._book(when=when, table=self.t1)

		out = res_api.get_availability(self.outlet, when, 90, 2)

		self.assertNotIn(self.t1, [t["name"] for t in out["available"]])
		self.assertIn(self.t1, [t["name"] for t in out["already_booked"]])

	def test_non_overlapping_booking_stays_available(self):
		first = add_to_date(now_datetime(), hours=3)
		self._book(when=first, table=self.t1, duration_minutes=60)

		# Two hours later the first sitting is long finished.
		out = res_api.get_availability(self.outlet, add_to_date(first, hours=2), 60, 2)
		self.assertIn(self.t1, [t["name"] for t in out["available"]])

	# ---------------------------------------------------------- overbooking ---

	def test_overlapping_booking_is_rejected_for_non_manager(self):
		when = add_to_date(now_datetime(), hours=3)
		self._book(when=when, table=self.t1)

		original_roles = frappe.get_roles

		# Simulate a host without manager rights.
		frappe.local.flags.pop("_roles_cache", None)
		try:
			frappe.get_roles = lambda *a, **k: ["RMS Waiter"]
			with self.assertRaises(frappe.ValidationError):
				self._book(when=add_to_date(when, minutes=30), table=self.t1)
		finally:
			frappe.get_roles = original_roles

	def test_manager_may_overbook_and_it_is_audited(self):
		when = add_to_date(now_datetime(), hours=3)
		self._book(when=when, table=self.t1)

		# Administrator carries System Manager, so the override path applies.
		second = self._book(when=add_to_date(when, minutes=30), table=self.t1)

		self.assertEqual(second["reservation_status"], "Confirmed")
		comments = frappe.get_all(
			"Comment",
			filters={
				"reference_doctype": "RMS Reservation",
				"reference_name": second["reservation"],
				"comment_type": "Info",
			},
			pluck="content",
		)
		self.assertTrue(
			any("Overbooked" in c for c in comments),
			f"override was not written to the timeline: {comments}",
		)

	def test_party_larger_than_table_is_rejected(self):
		with self.assertRaises(frappe.ValidationError):
			self._book(party_size=99, table=self.t1)

	# ------------------------------------------------------------ lifecycle ---

	def test_confirming_marks_the_table_reserved(self):
		self._book(table=self.t1)
		self.assertEqual(frappe.db.get_value("RMS Dining Table", self.t1, "status"), "Reserved")

	def test_cancelling_frees_the_table(self):
		booked = self._book(table=self.t1)
		res_api.cancel_reservation(booked["reservation"], reason="Guest called off")

		self.assertEqual(frappe.db.get_value("RMS Dining Table", self.t1, "status"), "Available")

	def test_seating_occupies_the_table(self):
		booked = self._book(table=self.t1)
		out = res_api.seat_reservation(booked["reservation"])

		self.assertEqual(out["reservation_status"], "Seated")
		self.assertEqual(frappe.db.get_value("RMS Dining Table", self.t1, "status"), "Occupied")
		self.assertTrue(frappe.db.get_value("RMS Reservation", booked["reservation"], "seated_at"))

	def test_a_live_order_blocks_seating(self):
		booked = self._book(table=self.t1)
		frappe.db.set_value("RMS Dining Table", self.t1, "current_active_order", "RMS-ORD-FAKE")

		with self.assertRaises(frappe.ValidationError):
			res_api.seat_reservation(booked["reservation"])

	# -------------------------------------------------------------- no-show ---

	def test_no_show_released_after_grace_period(self):
		# Booked 40 minutes ago with a 15 minute grace: well past due.
		booked = self._book(when=add_to_date(now_datetime(), minutes=-40), table=self.t1)

		released = release_no_shows()

		self.assertIn(booked["reservation"], released)
		self.assertEqual(frappe.db.get_value("RMS Reservation", booked["reservation"], "status"), "No Show")
		self.assertEqual(frappe.db.get_value("RMS Dining Table", self.t1, "status"), "Available")

	def test_reservation_inside_grace_period_survives(self):
		booked = self._book(when=add_to_date(now_datetime(), minutes=-5), table=self.t1)

		released = release_no_shows()

		self.assertNotIn(booked["reservation"], released)
		self.assertEqual(frappe.db.get_value("RMS Reservation", booked["reservation"], "status"), "Confirmed")

	def test_reservation_book_lists_upcoming(self):
		self._book(when=add_to_date(now_datetime(), hours=2), table=self.t1)
		rows = res_api.get_reservations(self.outlet)

		self.assertEqual(len(rows), 1)
		self.assertEqual(rows[0]["table_number"], "T1")


class TestRMSWaitlist(FrappeTestCase):
	@classmethod
	def setUpClass(cls):
		super().setUpClass()
		cls.outlet = ensure_outlet()
		frappe.db.commit()

	def setUp(self):
		self._clear()
		self.table = f"{self.outlet} - T1"
		frappe.db.set_value(
			"RMS Dining Table",
			self.table,
			{"status": "Available", "current_active_order": None},
		)

	def tearDown(self):
		self._clear()

	def _clear(self):
		for name in frappe.get_all("RMS Waitlist", filters={"outlet": self.outlet}, pluck="name"):
			frappe.delete_doc("RMS Waitlist", name, force=True, ignore_permissions=True)

	def _join(self, guest, party_size=2):
		return res_api.add_to_waitlist(outlet=self.outlet, guest_name=guest, party_size=party_size)

	def test_queue_is_ordered_by_arrival(self):
		first = self._join("Alice")
		second = self._join("Bob")

		self.assertEqual(first["position"], 1)
		self.assertEqual(second["position"], 2)

		queue = res_api.get_waitlist(self.outlet)
		self.assertEqual([r["guest_name"] for r in queue], ["Alice", "Bob"])

	def test_notify_then_seat_advances_the_queue(self):
		first = self._join("Alice")
		self._join("Bob")

		res_api.notify_waitlist_guest(first["entry"])
		self.assertEqual(frappe.db.get_value("RMS Waitlist", first["entry"], "status"), "Notified")

		res_api.seat_waitlist_guest(first["entry"], self.table)
		self.assertEqual(frappe.db.get_value("RMS Waitlist", first["entry"], "status"), "Seated")
		self.assertEqual(frappe.db.get_value("RMS Dining Table", self.table, "status"), "Occupied")

		# Bob is now front of house.
		queue = res_api.get_waitlist(self.outlet)
		self.assertEqual([r["guest_name"] for r in queue], ["Bob"])
		self.assertEqual(queue[0]["position"], 1)

	def test_seating_twice_is_rejected(self):
		entry = self._join("Alice")
		res_api.seat_waitlist_guest(entry["entry"], self.table)

		frappe.db.set_value("RMS Dining Table", self.table, "current_active_order", None)
		with self.assertRaises(frappe.ValidationError):
			res_api.seat_waitlist_guest(entry["entry"], self.table)

	def test_guest_who_leaves_drops_out_of_the_queue(self):
		entry = self._join("Alice")
		res_api.remove_from_waitlist(entry["entry"], reason="Got tired of waiting")

		self.assertEqual(res_api.get_waitlist(self.outlet), [])
