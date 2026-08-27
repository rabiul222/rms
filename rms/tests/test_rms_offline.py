# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Replay of orders taken while a terminal was offline — FR-02, EC-05, EC-23, EC-24.

**Scope, stated precisely, because the SRS overpromises here.** Frappe Desk is a
client-side app served by a server: once the POS page is loaded, losing the network does
not stop it rendering or taking orders, only submitting them. That window — a WiFi flap,
an ISP blip, a server restart mid-service — is what these tests cover.

What is *not* covered, and is not achievable on Desk without a service worker: a cold
start or a page reload with no network. That is a blank page, verified in a browser.
NFR-05's "72 hours disconnected" therefore remains unmet by design, not by omission.

The contract that makes any of this safe is ``idempotency_key``: a terminal that cannot
tell whether its request landed must be able to send it again without charging twice.
"""

import frappe
from frappe.tests.utils import FrappeTestCase
from frappe.utils import flt

from rms.api import pos
from rms.tests.fixtures import (
	BEER,
	BURGER,
	close_open_shifts,
	ensure_outlet,
	open_test_shift,
)


class TestRMSOfflineSync(FrappeTestCase):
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

	def _queued(self, key, paid=True, **overrides):
		"""A payload shaped exactly as the POS outbox stores it."""
		payload = {
			"outlet": self.outlet,
			"order_type": "Counter",
			"shift_session": self.shift.name,
			"idempotency_key": key,
			"items": [
				{"item_code": BURGER, "qty": 1, "rate": 200, "course": "Main Course"},
				{"item_code": BEER, "qty": 1, "rate": 100, "course": "Beverage"},
			],
		}
		if paid:
			payload["payments"] = [{"mode_of_payment": "Cash", "amount": 300}]
		payload.update(overrides)
		return payload

	def _key(self, suffix):
		return f"offline-{frappe.generate_hash(length=10)}-{suffix}"

	# ---------------------------------------------------------------- replay ---

	def test_queued_order_replays_as_paid_not_as_an_open_ticket(self):
		"""Money changed hands at the terminal; a replay that lost it leaves the drawer over."""
		key = self._key("paid")
		result = pos.sync_offline_orders([self._queued(key)])

		row = result["synced"][0]
		self.assertEqual(row["status"], "success")
		self.assertTrue(row["invoice_id"], "queued order replayed without a Sales Invoice")

		order = frappe.get_doc("RMS Order", row["order_id"])
		self.assertEqual(order.status, "Paid")
		self.assertEqual(order.idempotency_key, key)
		self.assertEqual(frappe.db.get_value("Sales Invoice", order.sales_invoice, "docstatus"), 1)

	def test_queued_order_carries_its_tip(self):
		"""A tip taken offline is a liability the replay must still raise."""
		key = self._key("tip")
		payload = self._queued(key)
		payload["payments"] = [{"mode_of_payment": "Cash", "amount": 350}]
		payload["tip_amount"] = 50

		result = pos.sync_offline_orders([payload])
		order = frappe.get_doc("RMS Order", result["synced"][0]["order_id"])

		self.assertAlmostEqual(flt(order.tip_amount), 50.0)
		self.assertAlmostEqual(order.get_total_payable(), flt(order.grand_total) + 50.0)

	def test_unpaid_queued_order_still_replays(self):
		"""A dine-in ticket fired offline but not yet settled is legitimate."""
		key = self._key("open")
		result = pos.sync_offline_orders([self._queued(key, paid=False)])

		order = frappe.get_doc("RMS Order", result["synced"][0]["order_id"])
		self.assertFalse(order.sales_invoice)
		self.assertNotEqual(order.status, "Paid")

	# ----------------------------------------------------------- idempotency ---

	def test_replaying_the_same_batch_twice_creates_one_order(self):
		"""The whole point of the outbox: a terminal that cannot tell whether its request
		landed retries, and must not double-charge the guest."""
		key = self._key("dupe")
		batch = [self._queued(key)]

		first = pos.sync_offline_orders(batch)["synced"][0]
		second = pos.sync_offline_orders(batch)["synced"][0]

		self.assertEqual(first["order_id"], second["order_id"])
		self.assertTrue(second["duplicate"])
		self.assertEqual(frappe.db.count("RMS Order", {"idempotency_key": key}), 1)

		invoices = frappe.db.count("Sales Invoice", {"rms_order": first["order_id"], "docstatus": 1})
		self.assertEqual(invoices, 1, "replaying the batch posted a second Sales Invoice")

	# --------------------------------------------------------- fault isolation ---

	def test_one_bad_order_does_not_strand_the_rest_of_the_batch(self):
		"""A terminal syncing a night's backlog must not lose 40 good orders to 1 bad one."""
		good_a, bad, good_b = self._key("a"), self._key("bad"), self._key("b")

		batch = [
			self._queued(good_a),
			# No such item: this payload can never succeed, however often it is retried.
			self._queued(bad, items=[{"item_code": "_RMS Nonexistent Item", "qty": 1, "rate": 10}]),
			self._queued(good_b),
		]

		rows = {r["idempotency_key"]: r for r in pos.sync_offline_orders(batch)["synced"]}

		self.assertEqual(rows[good_a]["status"], "success")
		self.assertEqual(rows[good_b]["status"], "success")
		self.assertEqual(rows[bad]["status"], "error")
		self.assertTrue(rows[bad]["error"])

		# The client keys its retry off exactly this: succeeded rows leave the outbox.
		self.assertEqual(len([r for r in rows.values() if r["status"] == "success"]), 2)

	def test_every_result_is_tagged_with_its_key(self):
		"""Without this the client cannot tell which entries to drop from the outbox."""
		keys = [self._key("k1"), self._key("k2")]
		rows = pos.sync_offline_orders([self._queued(k) for k in keys])["synced"]

		self.assertEqual([r["idempotency_key"] for r in rows], keys)
