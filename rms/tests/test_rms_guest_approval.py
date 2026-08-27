# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Staff approval, menu restriction and second rounds for QR ordering — FR-12.

Three features that arrived together because they answer the same complaint: a scanned
order used to reach the kitchen with nobody in the loop, off every Item on the site, and
each round opened a bill of its own.

Modelled on Odoo's ``pos_self_order`` — ``self_ordering_mode`` becomes
``qr_self_order_mode``, ``limit_categories`` + ``iface_available_categ_ids`` become
``qr_limit_categories`` + ``qr_item_groups``, and the phone keeping its order id is Odoo's
``uuid`` mechanism. The one addition is ``Menu + Ordering (Staff Approval)``: Odoo gates an
unattended order with ``pay_after: each``, and this app exposes no payment to Guest.

The tests are weighted the way the guest suite is — toward what an unauthenticated caller
can try. Two carry the most weight:

* ``test_a_hidden_item_cannot_be_ordered_by_crafting_a_request`` — what makes the category
  restriction a rule rather than decoration.
* ``test_a_handle_for_another_tables_order_is_refused`` — the order handle is an id anyone
  can type, so it must never reach a bill it does not belong to.
"""

import frappe
from frappe.tests.utils import FrappeTestCase
from frappe.utils import flt

from rms.api import guest, pos
from rms.tests.fixtures import (
	BAR_GROUP,
	BEER,
	BURGER,
	CHEESE,
	TEST_PREFIX,
	close_open_shifts,
	ensure_item,
	ensure_item_group,
	ensure_outlet,
	open_test_shift,
	set_qr_config,
)


class GuestApprovalBase(FrappeTestCase):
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
		self._free_table()
		self.token = frappe.db.get_value("RMS Dining Table", self.table, "qr_token")

	def tearDown(self):
		close_open_shifts(self.outlet)

	def _free_table(self):
		frappe.db.set_value(
			"RMS Dining Table",
			self.table,
			{
				"status": "Available",
				"current_active_order": None,
				"occupied_since": None,
				"current_server": None,
			},
		)

	def _scan(self, items=None, **kwargs):
		return guest.place_order(self.token, items or [{"item_code": BURGER, "qty": 2}], **kwargs)

	def _dine_in_order(self, items=None):
		"""A submitted bill sitting on the table, the way a waiter would have left it."""
		result = pos.submit_pos_order(
			{
				"outlet": self.outlet,
				"order_type": "Dine-In",
				"table": self.table,
				"shift_session": self.shift.name,
				"items": items or [{"item_code": BEER, "qty": 1, "rate": 150, "course": "Beverage"}],
			}
		)
		return frappe.get_doc("RMS Order", result["order_id"])

	def _tickets(self, order):
		return frappe.db.count("RMS KDS Ticket", {"order": order})


class TestRMSGuestModes(GuestApprovalBase):
	"""Odoo's `self_ordering_mode`, and what each value actually does."""

	def test_disabled_refuses_the_scan(self):
		set_qr_config(self.outlet, mode="Disabled")

		with self.assertRaises(frappe.PermissionError):
			guest.get_menu(self.token)

	def test_disabled_looks_exactly_like_a_bad_token(self):
		"""Or the mode becomes a way to learn that a token is real but switched off."""
		set_qr_config(self.outlet, mode="Disabled")

		with self.assertRaises(frappe.PermissionError) as off:
			guest.get_menu(self.token)
		with self.assertRaises(frappe.PermissionError) as bogus:
			guest.get_menu("not-a-real-token")

		self.assertEqual(str(off.exception), str(bogus.exception))

	def test_menu_only_serves_the_menu_but_takes_no_orders(self):
		"""Odoo's `consultation`: a digital menu card, nothing more."""
		set_qr_config(self.outlet, mode="Menu Only")

		menu = guest.get_menu(self.token)
		self.assertFalse(menu["can_order"])
		self.assertTrue(any(i["item_code"] == BURGER for i in menu["items"]))

		# The page hides its basket in this mode, so reaching here is a crafted request.
		with self.assertRaises(frappe.ValidationError):
			self._scan()

	def test_staff_approval_is_reported_to_the_phone(self):
		menu = guest.get_menu(self.token)
		self.assertTrue(menu["can_order"])
		self.assertTrue(menu["requires_approval"])

	def test_menu_plus_ordering_does_not_ask_for_approval(self):
		set_qr_config(self.outlet, mode="Menu + Ordering")
		self.assertFalse(guest.get_menu(self.token)["requires_approval"])


class TestRMSGuestApproval(GuestApprovalBase):
	def test_accepting_a_lone_draft_submits_it_and_occupies_the_table(self):
		draft = self._scan()["order_id"]

		result = pos.accept_guest_order(draft)

		order = frappe.get_doc("RMS Order", draft)
		self.assertEqual(order.docstatus, 1)
		self.assertIsNone(result["merged_into"])
		self.assertTrue(self._tickets(draft), "accepting produced no kitchen ticket")
		self.assertEqual(frappe.db.get_value("RMS Dining Table", self.table, "current_active_order"), draft)

	def test_accepting_merges_onto_the_tables_open_bill(self):
		"""The bug this feature exists to close: one table, one bill.

		`current_active_order` is a single Link, so a second submitted order on the table
		overwrites it and the first silently leaves the floor plan while staying open.
		"""
		bill = self._dine_in_order()
		draft = self._scan([{"item_code": BURGER, "qty": 1}])["order_id"]

		result = pos.accept_guest_order(draft)

		self.assertEqual(result["merged_into"], bill.name)
		bill.reload()
		self.assertTrue(any(row.item_code == BURGER for row in bill.items))

		retired = frappe.get_doc("RMS Order", draft)
		self.assertEqual(retired.status, "Merged")
		self.assertEqual(retired.merged_into, bill.name)
		self.assertEqual(retired.docstatus, 0)

		self.assertEqual(
			frappe.db.get_value("RMS Dining Table", self.table, "current_active_order"), bill.name
		)
		# Scoped to the two orders this test created rather than to the table: a dev site
		# accumulates settled and abandoned orders on the same table across runs, and
		# counting those would make the assertion pass or fail on history.
		live = frappe.get_all(
			"RMS Order",
			filters={
				"name": ("in", [bill.name, draft]),
				"docstatus": 1,
				"sales_invoice": ("in", (None, "")),
			},
			pluck="name",
		)
		self.assertEqual(live, [bill.name], "the party was left holding two bills")

	def test_a_merged_line_carries_its_server_side_rate(self):
		"""`add_order_items` honours a payload rate on purpose, so the merge must not
		hand it anything a phone ever touched."""
		bill = self._dine_in_order()
		menu_rate = next(i["rate"] for i in guest.get_menu(self.token)["items"] if i["item_code"] == BURGER)

		draft = guest.place_order(self.token, [{"item_code": BURGER, "qty": 1, "rate": 1}])["order_id"]
		pos.accept_guest_order(draft)

		bill.reload()
		row = next(r for r in bill.items if r.item_code == BURGER)
		self.assertEqual(flt(row.rate), flt(menu_rate))

	def test_a_merged_modifier_lands_on_its_own_row(self):
		"""Modifiers are flat and joined by `item_row_idx`, so a merge must re-key them
		against the row's position in the *target* order, not in the draft."""
		bill = self._dine_in_order()
		draft = guest.place_order(
			self.token,
			[{"item_code": BURGER, "qty": 1, "modifiers": [{"modifier_item": CHEESE, "qty": 1}]}],
		)["order_id"]

		pos.accept_guest_order(draft)

		bill.reload()
		row = next(r for r in bill.items if r.item_code == BURGER)
		mod = next(m for m in bill.item_modifiers if m.modifier_item == CHEESE)
		self.assertEqual(mod.item_row_idx, row.idx)
		self.assertEqual(mod.order_item_row, row.name)

	def test_double_tapping_accept_adds_the_round_once(self):
		bill = self._dine_in_order()
		draft = self._scan([{"item_code": BURGER, "qty": 1}])["order_id"]

		pos.accept_guest_order(draft)
		bill.reload()
		after_first = flt(bill.total_qty)

		second = pos.accept_guest_order(draft)
		bill.reload()

		self.assertTrue(second["duplicate"])
		self.assertEqual(flt(bill.total_qty), after_first)

	def test_accepting_fires_the_kitchen_only_for_the_new_lines(self):
		bill = self._dine_in_order()
		before = self._tickets(bill.name)
		draft = self._scan([{"item_code": BURGER, "qty": 1}])["order_id"]

		pos.accept_guest_order(draft)

		self.assertEqual(self._tickets(bill.name), before + 1)

	def test_turning_an_order_down_leaves_the_kitchen_alone(self):
		draft = self._scan()["order_id"]

		pos.reject_guest_order(draft, reason="Kitchen closing")

		order = frappe.get_doc("RMS Order", draft)
		self.assertEqual(order.status, "Cancelled")
		self.assertEqual(order.docstatus, 0)
		self.assertFalse(self._tickets(draft))
		self.assertFalse(frappe.db.get_value("RMS Dining Table", self.table, "current_active_order"))

		comments = frappe.get_all(
			"Comment",
			filters={"reference_doctype": "RMS Order", "reference_name": draft},
			pluck="content",
		)
		self.assertTrue(any("Kitchen closing" in c for c in comments))

	def test_a_rejected_order_cannot_then_be_accepted(self):
		draft = self._scan()["order_id"]
		pos.reject_guest_order(draft, reason="Wrong table")

		with self.assertRaises(frappe.ValidationError):
			pos.accept_guest_order(draft)

	def test_a_resolved_draft_leaves_the_board(self):
		"""`Merged` and `Cancelled` are outside OPEN_ORDER_STATUSES, and `set_status` must
		not re-derive them back to Draft on any later save."""
		self._dine_in_order()
		merged = self._scan([{"item_code": BURGER, "qty": 1}])["order_id"]
		pos.accept_guest_order(merged)

		rejected = self._scan([{"item_code": BEER, "qty": 1}])["order_id"]
		pos.reject_guest_order(rejected, reason="No")

		live = {row["name"] for row in pos.get_active_orders(self.outlet, limit=60)}
		self.assertNotIn(merged, live)
		self.assertNotIn(rejected, live)

	def test_accepting_needs_an_open_shift(self):
		draft = self._scan()["order_id"]
		close_open_shifts(self.outlet)

		with self.assertRaises(frappe.ValidationError):
			pos.accept_guest_order(draft)

	def test_accepting_restamps_the_shift_and_the_server(self):
		"""Revenue belongs to the drawer that accepts it — a party can sit on a scanned
		menu straight through a handover."""
		draft = self._scan()["order_id"]
		close_open_shifts(self.outlet)
		later = open_test_shift(self.outlet)

		pos.accept_guest_order(draft)

		order = frappe.get_doc("RMS Order", draft)
		self.assertEqual(order.shift_session, later.name)
		self.assertEqual(order.server, frappe.session.user)
		self.assertEqual(
			frappe.db.get_value("RMS Dining Table", self.table, "current_server"),
			frappe.session.user,
		)

	def test_a_pos_order_cannot_be_accepted_through_this_path(self):
		bill = self._dine_in_order()

		with self.assertRaises(frappe.ValidationError):
			pos.accept_guest_order(bill.name)

	def test_the_phone_follows_a_merged_order(self):
		bill = self._dine_in_order()
		draft = self._scan([{"item_code": BURGER, "qty": 1}])["order_id"]
		pos.accept_guest_order(draft)

		status = guest.get_order_status(self.token, draft)

		self.assertEqual(status["order_id"], bill.name)
		self.assertFalse(status["awaiting_approval"])
		bill.reload()
		self.assertEqual(flt(status["grand_total"]), flt(bill.grand_total))

	def test_a_waiting_order_says_so_to_the_phone(self):
		draft = self._scan()["order_id"]

		self.assertTrue(guest.get_order_status(self.token, draft)["awaiting_approval"])

	def test_a_guest_note_reaches_staff(self):
		"""`guest_notes` was written by every QR order and read by nothing."""
		draft = self._scan(notes="No peanuts, severe allergy")["order_id"]

		row = next(r for r in pos.get_active_orders(self.outlet, limit=60) if r["name"] == draft)
		self.assertIn("peanuts", row["guest_notes"])

	def test_a_guest_note_follows_the_food_onto_the_merged_bill(self):
		bill = self._dine_in_order()
		draft = self._scan([{"item_code": BURGER, "qty": 1}], notes="No peanuts")["order_id"]

		pos.accept_guest_order(draft)

		comments = frappe.get_all(
			"Comment",
			filters={"reference_doctype": "RMS Order", "reference_name": bill.name},
			pluck="content",
		)
		self.assertTrue(any("peanuts" in c for c in comments))


class TestRMSGuestRoundsUnderApproval(GuestApprovalBase):
	"""A party orders in rounds, and the gate has to hold for all of them.

	Two shapes, decided by whether anyone has looked at the bill yet: a round onto a draft
	nobody has accepted joins it plainly, and a round onto a live bill joins it flagged so
	it waits for a human of its own. Either way there is one bill until it is paid.
	"""

	def _pending(self, order):
		return frappe.db.count("RMS Order Item", {"parent": order, "awaiting_approval": 1, "is_voided": 0})

	# ------------------------------------------------- round onto a draft ---

	def test_a_round_onto_a_pending_draft_joins_it(self):
		"""One party ordering in bursts should cost staff one decision, not one per burst."""
		first = self._scan([{"item_code": BURGER, "qty": 1}])

		second = self._scan([{"item_code": BEER, "qty": 2}], order=first["order_id"])

		self.assertEqual(second["order_id"], first["order_id"])
		self.assertTrue(second["pending_approval"])
		order = frappe.get_doc("RMS Order", first["order_id"])
		self.assertEqual(order.docstatus, 0)
		self.assertTrue(any(r.item_code == BEER for r in order.items))
		# The whole order is waiting, so no line needs a flag of its own.
		self.assertEqual(self._pending(order.name), 0)

	def test_accepting_a_grown_draft_fires_everything_once(self):
		first = self._scan([{"item_code": BURGER, "qty": 1}])
		self._scan([{"item_code": BEER, "qty": 1}], order=first["order_id"])

		pos.accept_guest_order(first["order_id"])

		order = frappe.get_doc("RMS Order", first["order_id"])
		self.assertEqual(order.docstatus, 1)
		self.assertTrue(all(r.is_fired for r in order.items), "a line was left unfired")

	# -------------------------------------------- round onto a live bill ---

	def test_a_round_onto_a_live_bill_does_not_reach_the_kitchen(self):
		"""The whole point: the gate covers the whole meal, not only the first round."""
		first = self._scan([{"item_code": BURGER, "qty": 1}])
		pos.accept_guest_order(first["order_id"])
		tickets = self._tickets(first["order_id"])

		second = self._scan([{"item_code": BEER, "qty": 1}], order=first["order_id"])

		self.assertEqual(second["order_id"], first["order_id"])
		self.assertTrue(second["pending_approval"])
		self.assertEqual(self._pending(first["order_id"]), 1)
		self.assertEqual(self._tickets(first["order_id"]), tickets, "an unapproved round reached the pass")

	def test_approving_the_round_fires_only_the_new_lines(self):
		first = self._scan([{"item_code": BURGER, "qty": 1}])
		pos.accept_guest_order(first["order_id"])
		before = self._tickets(first["order_id"])
		self._scan([{"item_code": BEER, "qty": 1}], order=first["order_id"])

		result = pos.accept_guest_order(first["order_id"])

		self.assertEqual(result["approved_items"], 1)
		self.assertEqual(self._tickets(first["order_id"]), before + 1)
		self.assertEqual(self._pending(first["order_id"]), 0)

		order = frappe.get_doc("RMS Order", first["order_id"])
		burger = next(r for r in order.items if r.item_code == BURGER)
		fired = frappe.get_all("RMS KDS Ticket Item", filters={"order_item_row": burger.name}, pluck="name")
		self.assertEqual(len(fired), 1, "the first round was sent to the pass twice")

	def test_turning_down_a_round_voids_it_without_killing_the_bill(self):
		first = self._scan([{"item_code": BURGER, "qty": 1}])
		pos.accept_guest_order(first["order_id"])
		before = flt(frappe.db.get_value("RMS Order", first["order_id"], "grand_total"))
		self._scan([{"item_code": BEER, "qty": 1}], order=first["order_id"])

		result = pos.reject_guest_order(first["order_id"], reason="Bar closed")

		self.assertEqual(result["removed_items"], 1)
		order = frappe.get_doc("RMS Order", first["order_id"])
		self.assertEqual(order.docstatus, 1, "refusing a round cancelled the whole bill")
		self.assertEqual(order.status, "In Progress")
		self.assertEqual(self._pending(order.name), 0)
		beer = next(r for r in order.items if r.item_code == BEER)
		self.assertTrue(beer.is_voided)
		self.assertEqual(flt(beer.net_amount), 0.0)
		self.assertEqual(flt(order.grand_total), before, "the guest was billed for a refused round")

	def test_a_bill_carrying_an_unapproved_round_cannot_be_settled(self):
		"""Otherwise the guest pays for food the kitchen never saw."""
		first = self._scan([{"item_code": BURGER, "qty": 1}])
		pos.accept_guest_order(first["order_id"])
		self._scan([{"item_code": BEER, "qty": 1}], order=first["order_id"])

		total = flt(frappe.db.get_value("RMS Order", first["order_id"], "grand_total"))
		with self.assertRaises(frappe.ValidationError):
			pos.settle_order(first["order_id"], [{"mode_of_payment": "Cash", "amount": total}])

	def test_a_settled_bill_sends_the_next_round_to_a_new_order(self):
		first = self._scan([{"item_code": BURGER, "qty": 1}])
		pos.accept_guest_order(first["order_id"])
		total = flt(frappe.db.get_value("RMS Order", first["order_id"], "grand_total"))
		pos.settle_order(first["order_id"], [{"mode_of_payment": "Cash", "amount": total}])

		second = self._scan([{"item_code": BEER, "qty": 1}], order=first["order_id"])

		self.assertNotEqual(second["order_id"], first["order_id"])
		self.assertTrue(second["pending_approval"])

	def test_the_board_reports_how_many_items_are_waiting(self):
		first = self._scan([{"item_code": BURGER, "qty": 1}])
		pos.accept_guest_order(first["order_id"])
		self._scan([{"item_code": BEER, "qty": 2}], order=first["order_id"])

		row = next(r for r in pos.get_active_orders(self.outlet, limit=60) if r["name"] == first["order_id"])
		self.assertEqual(row["pending_items"], 1)

	def test_a_pending_round_notifies_the_order_board(self):
		first = self._scan([{"item_code": BURGER, "qty": 1}])
		pos.accept_guest_order(first["order_id"])
		events = []
		publish_realtime = frappe.publish_realtime

		def capture_realtime(*args, **kwargs):
			events.append(
				{
					"event": kwargs.get("event", args[0] if args else None),
					"message": kwargs.get("message", args[1] if len(args) > 1 else None),
				}
			)

		self.addCleanup(setattr, frappe, "publish_realtime", publish_realtime)
		frappe.publish_realtime = capture_realtime

		self._scan([{"item_code": BEER, "qty": 1}], order=first["order_id"])

		self.assertTrue(
			any(
				e["event"] == "rms_guest_order_pending"
				and e["message"]["order"] == first["order_id"]
				and e["message"]["pending"]
				for e in events
			),
			"an open Active Orders board would wait for the poll instead of refreshing",
		)

	def test_the_phone_is_told_the_round_is_waiting(self):
		first = self._scan([{"item_code": BURGER, "qty": 1}])
		pos.accept_guest_order(first["order_id"])
		self._scan([{"item_code": BEER, "qty": 1}], order=first["order_id"])

		status = guest.get_order_status(self.token, first["order_id"])
		self.assertTrue(status["awaiting_approval"])

	def test_a_resolved_draft_is_never_appended_to(self):
		"""`Merged` and `Cancelled` drafts are dealt with; food added to one would be lost."""
		declined = self._scan([{"item_code": BURGER, "qty": 1}])["order_id"]
		pos.reject_guest_order(declined, reason="No")

		later = self._scan([{"item_code": BEER, "qty": 1}], order=declined)

		self.assertNotEqual(later["order_id"], declined)


class TestRMSGuestRounds(GuestApprovalBase):
	"""Odoo's order handle: the phone keeps its id so a round joins the same bill."""

	def setUp(self):
		super().setUp()
		set_qr_config(self.outlet, mode="Menu + Ordering")

	def test_a_second_round_joins_the_same_order(self):
		first = self._scan([{"item_code": BURGER, "qty": 1}])
		before = self._tickets(first["order_id"])

		second = self._scan([{"item_code": BEER, "qty": 2}], order=first["order_id"])

		self.assertEqual(second["order_id"], first["order_id"])
		order = frappe.get_doc("RMS Order", first["order_id"])
		self.assertTrue(any(r.item_code == BEER for r in order.items))
		self.assertEqual(self._tickets(order.name), before + 1)

	def test_a_second_round_does_not_re_cook_the_first(self):
		first = self._scan([{"item_code": BURGER, "qty": 1}])
		self._scan([{"item_code": BEER, "qty": 1}], order=first["order_id"])

		order = frappe.get_doc("RMS Order", first["order_id"])
		burger = next(r for r in order.items if r.item_code == BURGER)
		tickets = frappe.get_all("RMS KDS Ticket Item", filters={"order_item_row": burger.name}, pluck="name")
		self.assertEqual(len(tickets), 1, "the first round was sent to the pass twice")

	def test_a_retried_round_is_only_cooked_once(self):
		"""The order-level idempotency check cannot catch this: a round creates no new
		RMS Order, so there is no `idempotency_key` to find. `add_batch` on the rows is."""
		first = self._scan([{"item_code": BURGER, "qty": 1}])
		key = f"round-{frappe.generate_hash(length=8)}"

		self._scan([{"item_code": BEER, "qty": 2}], order=first["order_id"], idempotency_key=key)
		after = flt(frappe.db.get_value("RMS Order", first["order_id"], "total_qty"))
		tickets = self._tickets(first["order_id"])

		retry = self._scan([{"item_code": BEER, "qty": 2}], order=first["order_id"], idempotency_key=key)

		self.assertTrue(retry["duplicate"])
		self.assertEqual(flt(frappe.db.get_value("RMS Order", first["order_id"], "total_qty")), after)
		self.assertEqual(self._tickets(first["order_id"]), tickets)

	def test_a_note_on_a_later_round_does_not_erase_the_first(self):
		"""`guest_notes` is the only place an allergy exists. A guest who declares one on
		round 1 and asks for bread on round 2 must not lose the allergy."""
		first = self._scan([{"item_code": BURGER, "qty": 1}], notes="No peanuts, severe")
		self._scan([{"item_code": BEER, "qty": 1}], order=first["order_id"], notes="Extra bread")

		notes = frappe.db.get_value("RMS Order", first["order_id"], "guest_notes")
		self.assertIn("peanuts", notes)
		self.assertIn("bread", notes)

	def test_a_handle_for_another_tables_order_is_refused(self):
		"""The handle arrives from an unauthenticated client, so it is an id anyone can
		type. Without the table check it would be a way to add food to a stranger's bill."""
		other_table = frappe.db.get_value(
			"RMS Dining Table", {"outlet": self.outlet, "name": ("!=", self.table)}, "name"
		)
		if not other_table:
			self.skipTest("outlet has only one table")

		theirs = pos.submit_pos_order(
			{
				"outlet": self.outlet,
				"order_type": "Dine-In",
				"table": other_table,
				"shift_session": self.shift.name,
				"items": [{"item_code": BEER, "qty": 1, "rate": 150, "course": "Beverage"}],
			}
		)["order_id"]
		before = flt(frappe.db.get_value("RMS Order", theirs, "total_qty"))

		result = self._scan([{"item_code": BURGER, "qty": 1}], order=theirs)

		self.assertNotEqual(result["order_id"], theirs)
		self.assertEqual(flt(frappe.db.get_value("RMS Order", theirs, "total_qty")), before)

	def test_a_handle_for_a_settled_bill_starts_a_new_order(self):
		first = self._scan([{"item_code": BURGER, "qty": 1}])
		frappe.db.set_value("RMS Order", first["order_id"], "sales_invoice", "SINV-DUMMY")

		second = self._scan([{"item_code": BEER, "qty": 1}], order=first["order_id"])

		self.assertNotEqual(second["order_id"], first["order_id"])

	def test_a_nonsense_handle_starts_a_new_order(self):
		result = self._scan([{"item_code": BURGER, "qty": 1}], order="RMS-ORD-NOPE")
		self.assertTrue(result["order_id"])

	def test_the_mode_decides_whether_a_round_fires_not_where_it_lands(self):
		"""Both modes put the round on the same bill. Only one of them cooks it unasked."""
		set_qr_config(self.outlet, mode="Menu + Ordering")
		first = self._scan([{"item_code": BURGER, "qty": 1}])
		before = self._tickets(first["order_id"])

		self._scan([{"item_code": BEER, "qty": 1}], order=first["order_id"])
		self.assertEqual(self._tickets(first["order_id"]), before + 1, "an ungated round did not fire")

		set_qr_config(self.outlet, mode="Menu + Ordering (Staff Approval)")
		gated = self._scan([{"item_code": BEER, "qty": 1}], order=first["order_id"])

		self.assertEqual(gated["order_id"], first["order_id"], "the round left the bill")
		self.assertTrue(gated["pending_approval"])
		self.assertEqual(self._tickets(first["order_id"]), before + 1, "a gated round reached the pass")


class TestRMSGuestMenuRestriction(GuestApprovalBase):
	"""Odoo's `limit_categories` + `iface_available_categ_ids`, per outlet."""

	def _codes(self):
		return {i["item_code"] for i in guest.get_menu(self.token)["items"]}

	def test_no_restriction_shows_the_whole_menu(self):
		"""The upgrade rule: a site that has never configured this keeps its full menu."""
		set_qr_config(self.outlet)

		codes = self._codes()
		self.assertIn(BURGER, codes)
		self.assertIn(BEER, codes)

	def test_only_whitelisted_groups_are_shown(self):
		set_qr_config(self.outlet, item_groups=[BAR_GROUP])

		codes = self._codes()
		self.assertIn(BEER, codes)
		self.assertNotIn(BURGER, codes)

	def test_a_hidden_item_cannot_be_ordered_by_crafting_a_request(self):
		"""What makes the restriction a rule rather than decoration.

		Filtering only the display leaves every hidden item orderable by anyone who opens
		the network tab, because `_priced_lines` is what decides validity.
		"""
		set_qr_config(self.outlet, item_groups=[BAR_GROUP])

		with self.assertRaises(frappe.ValidationError):
			self._scan([{"item_code": BURGER, "qty": 1}])

	def test_a_hidden_modifier_cannot_be_ordered_either(self):
		set_qr_config(self.outlet, item_groups=[BAR_GROUP])

		with self.assertRaises(frappe.ValidationError):
			self._scan([{"item_code": BEER, "qty": 1, "modifiers": [{"modifier_item": CHEESE, "qty": 1}]}])

	def test_a_child_group_is_included(self):
		"""Whitelisting a parent must not hide everything filed beneath it.

		Resolved through the nested set (`lft`/`rgt`) rather than by walking upward the way
		`resolve_station_for_item` does — routing asks which ancestor is configured, this
		asks which items fall under one.
		"""
		parent = ensure_item_group(f"{TEST_PREFIX} Drinks", is_group=1)
		child = ensure_item_group(f"{TEST_PREFIX} Cocktails", parent=parent)
		cocktail = ensure_item(f"{TEST_PREFIX} Negroni", child, 400)

		set_qr_config(self.outlet, item_groups=[parent])

		self.assertIn(cocktail, self._codes())

	def test_the_till_menu_is_unaffected(self):
		"""The restriction is QR-only — a cashier ringing up an off-menu item is a real
		workflow, and the till is not an untrusted entry point."""
		set_qr_config(self.outlet, item_groups=[BAR_GROUP])

		till = {row["item_code"] for row in pos.get_menu_items(self.outlet)}
		self.assertIn(BURGER, till)
		self.assertNotIn(BURGER, self._codes())

	def test_restricting_to_nothing_is_refused(self):
		"""Odoo shows an empty menu here. On a table card that is a support call."""
		outlet = frappe.get_doc("RMS Restaurant Outlet", self.outlet)
		outlet.qr_limit_categories = 1
		outlet.set("qr_item_groups", [])

		with self.assertRaises(frappe.ValidationError):
			outlet.save()


class TestRMSGuestGates(GuestApprovalBase):
	def test_a_retired_table_is_refused(self):
		frappe.db.set_value("RMS Dining Table", self.table, "is_active", 0)
		self.addCleanup(frappe.db.set_value, "RMS Dining Table", self.table, "is_active", 1)

		with self.assertRaises(frappe.PermissionError):
			guest.get_menu(self.token)

	def test_a_draft_shift_does_not_count_as_open(self):
		"""`status` is allow_on_submit, so a draft amendment of a shift carries
		status = "Open" at docstatus 0 — and an order stamped against it belongs to a
		session that is never submitted and never reconciled.

		The value has to be forced: `before_submit` is what sets "Open", so a plain
		unsubmitted insert reads "Draft" and the naive version of this test is vacuous.
		"""
		close_open_shifts(self.outlet)

		draft_shift = frappe.get_doc(
			{
				"doctype": "RMS POS Shift Session",
				"outlet": self.outlet,
				"user": frappe.session.user,
				"opening_float_cash": 0,
			}
		)
		draft_shift.flags.ignore_permissions = True
		draft_shift.insert(ignore_permissions=True)
		frappe.db.set_value("RMS POS Shift Session", draft_shift.name, "status", "Open")

		self.assertFalse(guest.get_menu(self.token)["accepting_orders"])
		with self.assertRaises(frappe.ValidationError):
			self._scan()
