# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Thermal printing and the cash drawer — FR-19-001, FR-19-002.

Printing is the one subsystem whose real output nobody will ever look at closely: a
receipt is glanced at and binned, and a chit is thrown away as soon as the dish leaves.
Defects therefore survive for months. So these tests assert the **bytes**, and put a fake
printer on a real TCP socket to prove what actually goes over the wire.

Two properties matter more than any individual line of the layout:

* **The drawer opens on cash and only on cash.** A card sale that pops the till is how
  shrinkage starts.
* **A dead printer never breaks a sale.** Money is already in the drawer by the time
  anything is printed, so every path here degrades to a warning.
"""

import socket
import threading

import frappe
from frappe.tests.utils import FrappeTestCase
from frappe.utils import flt

from rms.api import pos, printing
from rms.printing.escpos import (
	CODEPAGE_WPC1252,
	CUT,
	ESC,
	INIT,
	Receipt,
	codepage_command,
	kick_drawer,
	substitute,
)
from rms.tests.fixtures import (
	BEER,
	BURGER,
	close_open_shifts,
	ensure_outlet,
	open_test_shift,
)


class FakePrinter:
	"""A socket that accepts one job and remembers the bytes, like a real printer would.

	Using a real socket rather than mocking :func:`socket.create_connection` is deliberate:
	the bug this catches is a payload that is built correctly and then never flushed.
	"""

	def __init__(self):
		self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
		self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
		self.sock.bind(("127.0.0.1", 0))
		self.sock.listen(1)
		self.host, self.port = self.sock.getsockname()
		self.received = b""
		self.thread = threading.Thread(target=self._serve, daemon=True)
		self.thread.start()

	def _serve(self):
		try:
			conn, _addr = self.sock.accept()
			with conn:
				while chunk := conn.recv(4096):
					self.received += chunk
		except OSError:
			pass

	def close(self):
		self.thread.join(timeout=3)
		self.sock.close()


def body(receipt):
	"""Bytes after the reset + codepage header, so layout assertions read as layout."""
	return receipt.bytes()[len(INIT) + len(CODEPAGE_WPC1252) :]


def free_port():
	"""A port nobody is listening on, to stand in for an unplugged printer."""
	with socket.socket() as s:
		s.bind(("127.0.0.1", 0))
		return s.getsockname()[1]


class TestESCPOSBuilder(FrappeTestCase):
	"""Pure byte construction — no Frappe, no printer."""

	def test_job_always_starts_with_a_reset(self):
		"""Without ESC @, a previous job that died with bold on corrupts this one."""
		self.assertTrue(Receipt().bytes().startswith(INIT))

	def test_columns_put_money_hard_right(self):
		line = body(Receipt(width=20).columns("Burger", "200.00")).split(b"\n")[0]
		self.assertEqual(line, b"Burger        200.00")
		self.assertEqual(len(line), 20)

	def test_a_long_name_is_truncated_but_the_amount_survives_intact(self):
		"""The right column carries the money: a truncated total is far worse than a
		truncated item name, so the name gives way."""
		line = body(Receipt(width=20).columns("Extremely Long Item Name", "1,250.00")).split(b"\n")[0]

		self.assertEqual(len(line), 20)
		self.assertTrue(line.endswith(b"1,250.00"))

	def test_wrapping_never_loses_a_word(self):
		note = "no onions no pickles extra sauce on the side please"
		out = body(Receipt(width=20).wrapped(note)).decode("cp1252")

		for word in note.split():
			self.assertIn(word, out)
		for line in out.splitlines():
			self.assertLessEqual(len(line), 20)

	def test_unprintable_characters_do_not_lose_the_receipt(self):
		"""A guest name the head has no glyph for must not raise; the total still matters."""
		out = Receipt(width=32).text("Grüße 日本語 ✓").bytes()
		self.assertIn(b"Gr", out)

	def test_cut_feeds_clear_of_the_tear_bar_first(self):
		out = Receipt().cut(feed_lines=4).bytes()
		self.assertTrue(out.endswith(b"\n\n\n\n" + CUT))

	def test_drawer_pulse_is_the_documented_escpos_sequence(self):
		self.assertEqual(kick_drawer(0, on_ms=50, off_ms=250), ESC + b"p" + bytes([0, 25, 125]))
		self.assertEqual(kick_drawer(1)[2], 1)

	def test_drawer_pulse_durations_are_clamped_into_one_byte(self):
		"""A too-long value would wrap and produce a pulse too short to throw the solenoid."""
		self.assertEqual(kick_drawer(0, on_ms=100_000, off_ms=100_000)[3], 255)

	def test_an_invalid_drawer_pin_is_rejected(self):
		with self.assertRaises(ValueError):
			kick_drawer(7)

	# ------------------------------------------------------------- codepages ---

	def test_the_taka_sign_reaches_the_head_as_letters_not_a_question_mark(self):
		"""The defect this was written for: ``fmt_money(x, currency="BDT")`` renders U+09F3,
		no ESC/POS page carries it, and every amount on every receipt printed as ``?``."""
		out = body(Receipt(width=32).text("৳ 1,234.50"))

		self.assertIn(b"Tk 1,234.50", out)
		self.assertNotIn(b"?", out)

	def test_substitution_happens_before_the_column_padding(self):
		"""``Tk`` is a character wider than ``৳``. Substituting after the padding was
		computed pushes the total one character past the head and wraps it."""
		line = body(Receipt(width=24).columns("Total", "৳ 1,234.50")).split(b"\n")[0]

		self.assertEqual(len(line), 24)
		self.assertTrue(line.endswith(b"Tk 1,234.50"))

	def test_a_symbol_the_page_can_carry_is_left_alone(self):
		"""cp1252 has the euro at 0x80. Substituting it to EUR would be a downgrade."""
		self.assertEqual(substitute("€ 10", "cp1252"), "€ 10")
		self.assertEqual(substitute("€ 10", "cp437"), "EUR 10")

	def test_the_truncation_marker_is_sized_after_substitution(self):
		"""U+2026 becomes three characters on cp437, so a fixed -1 overruns the line."""
		line = body(Receipt(width=20, codepage="cp437").columns("A Very Long Item Name", "9.00"))
		self.assertEqual(len(line.split(b"\n")[0]), 20)

	def test_the_head_is_told_which_page_the_bytes_were_encoded_in(self):
		"""Encoding as cp858 while the head is still on WPC1252 is mojibake that no test
		decoding with its own codec can see."""
		self.assertEqual(codepage_command("cp1252"), ESC + b"t" + bytes([16]))
		self.assertEqual(codepage_command("cp437"), ESC + b"t" + bytes([0]))
		self.assertEqual(codepage_command("cp858"), ESC + b"t" + bytes([19]))
		self.assertEqual(codepage_command("ISO-8859-15"), ESC + b"t" + bytes([40]))

		self.assertTrue(Receipt(codepage="cp437").bytes().startswith(INIT + ESC + b"t" + bytes([0])))

	def test_an_unmappable_codepage_still_prints_something(self):
		"""RMS Printer rejects these at save, so this is the belt to that braces — a
		receipt is not worth losing to a configuration error."""
		self.assertEqual(codepage_command("cp932"), CODEPAGE_WPC1252)


class TestRMSPrinting(FrappeTestCase):
	@classmethod
	def setUpClass(cls):
		super().setUpClass()
		cls.outlet = ensure_outlet()
		frappe.db.commit()

	def setUp(self):
		close_open_shifts(self.outlet)
		self.shift = open_test_shift(self.outlet)
		frappe.db.delete("RMS Printer", {"outlet": self.outlet})

	def tearDown(self):
		frappe.db.delete("RMS Printer", {"outlet": self.outlet})
		close_open_shifts(self.outlet)

	# ------------------------------------------------------------- helpers ---

	def _printer(self, host, port, **overrides):
		doc = frappe.get_doc(
			{
				"doctype": "RMS Printer",
				"printer_name": overrides.pop("printer_name", "Till 1"),
				"outlet": self.outlet,
				"purpose": "Receipt",
				"host": host,
				"port": port,
				"chars_per_line": 42,
				"is_active": 1,
				**overrides,
			}
		)
		doc.insert(ignore_permissions=True)
		return doc

	def _paid_order(self, mode="Cash"):
		result = pos.submit_pos_order(
			{
				"outlet": self.outlet,
				"order_type": "Counter",
				"shift_session": self.shift.name,
				"items": [
					{"item_code": BURGER, "qty": 2, "rate": 200, "course": "Main Course"},
					{"item_code": BEER, "qty": 1, "rate": 150, "course": "Beverage"},
				],
			}
		)
		order = frappe.get_doc("RMS Order", result["order_id"])
		pos.settle_order(order.name, [{"mode_of_payment": mode, "amount": order.get_total_payable()}])
		order.reload()
		return order

	# ---------------------------------------------------------------- output ---

	def test_receipt_reaches_the_printer_and_carries_the_total(self):
		fake = FakePrinter()
		self._printer(fake.host, fake.port)
		order = self._paid_order()

		result = printing.print_receipt(order.name)
		fake.close()

		self.assertTrue(result["printed"], result.get("error"))
		text = fake.received.decode("cp1252", errors="replace")

		self.assertIn(order.name, text)
		self.assertIn("TOTAL", text)
		self.assertIn(f"{flt(order.grand_total):,.2f}", text)
		self.assertTrue(fake.received.startswith(INIT))
		self.assertTrue(fake.received.rstrip().endswith(CUT.rstrip()) or CUT in fake.received)

	def test_no_amount_on_the_receipt_degrades_to_a_question_mark(self):
		"""The end-to-end form of the taka defect. Frappe renders BDT as ``৳ 1,234.50``;
		with the outlet on any such currency, every amount on the slip was ``? 1,234.50``
		— and nothing on the server side could see it, because the bytes were correct for
		a code page the head does not have."""
		fake = FakePrinter()
		self._printer(fake.host, fake.port)
		order = self._paid_order()

		printing.print_receipt(order.name)
		fake.close()

		self.assertNotIn(b"?", fake.received)

	def test_voided_lines_are_not_printed(self):
		"""A voided item on a guest's receipt is a dispute at the till."""
		fake = FakePrinter()
		self._printer(fake.host, fake.port)

		result = pos.submit_pos_order(
			{
				"outlet": self.outlet,
				"order_type": "Counter",
				"shift_session": self.shift.name,
				"items": [
					{"item_code": BURGER, "qty": 1, "rate": 200, "course": "Main Course"},
					{"item_code": BEER, "qty": 1, "rate": 150, "course": "Beverage"},
				],
			}
		)
		order = frappe.get_doc("RMS Order", result["order_id"])
		pos.void_order_item(order.name, order.items[1].name, "printed-void test")
		order.reload()

		printing.print_receipt(order.name)
		fake.close()

		text = fake.received.decode("cp1252", errors="replace")
		self.assertIn("Burger", text)
		self.assertNotIn("Beer", text)

	# ---------------------------------------------------------------- drawer ---

	def test_drawer_opens_for_a_cash_sale(self):
		fake = FakePrinter()
		self._printer(fake.host, fake.port, has_cash_drawer=1, drawer_pin="2")
		order = self._paid_order(mode="Cash")

		printing.print_receipt(order.name)
		fake.close()

		self.assertIn(kick_drawer(0), fake.received)

	def test_drawer_stays_shut_when_no_drawer_is_attached(self):
		fake = FakePrinter()
		self._printer(fake.host, fake.port, has_cash_drawer=0)
		order = self._paid_order(mode="Cash")

		printing.print_receipt(order.name)
		fake.close()

		self.assertNotIn(ESC + b"p", fake.received)

	def test_manual_drawer_open_is_audited(self):
		"""An unlogged way to open the till is exactly how shrinkage happens."""
		fake = FakePrinter()
		self._printer(fake.host, fake.port, has_cash_drawer=1)

		before = frappe.db.count(
			"Comment", {"reference_doctype": "RMS Restaurant Outlet", "reference_name": self.outlet}
		)
		result = printing.open_cash_drawer(self.outlet)
		fake.close()

		self.assertTrue(result["opened"], result.get("error"))
		after = frappe.db.count(
			"Comment", {"reference_doctype": "RMS Restaurant Outlet", "reference_name": self.outlet}
		)
		self.assertEqual(after, before + 1)

	# ------------------------------------------------------------- resilience ---

	def test_a_dead_printer_does_not_raise(self):
		"""Money is already in the drawer by the time anything prints. A jammed, unplugged
		or switched-off printer must degrade to a warning, never a failed sale."""
		self._printer("127.0.0.1", free_port())
		order = self._paid_order()

		result = printing.print_receipt(order.name)

		self.assertFalse(result["printed"])
		self.assertTrue(result["error"])
		self.assertEqual(frappe.db.get_value("RMS Order", order.name, "status"), "Paid")

	def test_no_printer_configured_is_a_supported_setup(self):
		"""An outlet printing from the browser dialog is a valid configuration."""
		order = self._paid_order()
		result = printing.print_receipt(order.name)

		self.assertFalse(result["printed"])
		self.assertEqual(result["reason"], "no_printer")

	def test_an_unknown_codepage_is_rejected_at_configuration_time(self):
		"""Otherwise it surfaces mid-service, with a queue waiting."""
		with self.assertRaises(frappe.ValidationError):
			self._printer("127.0.0.1", 9100, codepage="not-a-codec")

	def test_a_codec_no_thermal_head_understands_is_rejected_too(self):
		"""cp932 encodes fine in Python and has no ESC/POS page, so the head would read
		its bytes as WPC1252 and print a different character for every one of them."""
		with self.assertRaises(frappe.ValidationError):
			self._printer("127.0.0.1", 9100, codepage="cp932")

	def test_a_second_active_printer_for_the_same_role_is_rejected(self):
		"""Routing resolves exactly one, so the loser would silently never print again."""
		self._printer("127.0.0.1", 9100)

		with self.assertRaises(frappe.ValidationError):
			self._printer("127.0.0.2", 9100, printer_name="Till 2")

	def test_a_deactivated_printer_does_not_block_its_replacement(self):
		"""Swapping a dead till printer for a new one must not need a rename."""
		old = self._printer("127.0.0.1", 9100)
		old.is_active = 0
		old.save(ignore_permissions=True)

		self._printer("127.0.0.2", 9100, printer_name="Till 2")  # must not raise

	def test_two_stations_may_each_have_their_own_printer(self):
		"""The uniqueness rule is per role, not per outlet — a pass and a bar are two."""
		stations = frappe.get_all(
			"RMS KDS Station", filters={"outlet": self.outlet, "is_active": 1}, pluck="name", limit=2
		)
		if len(stations) < 2:
			self.skipTest("outlet has only one station")

		for index, station in enumerate(stations):
			self._printer(
				"127.0.0.1",
				9100,
				printer_name=f"Kitchen {index}",
				purpose="Kitchen",
				kds_station=station,
			)

	# --------------------------------------------------------------- kitchen ---

	def _fire_order(self):
		result = pos.submit_pos_order(
			{
				"outlet": self.outlet,
				"order_type": "Counter",
				"shift_session": self.shift.name,
				"items": [
					{
						"item_code": BURGER,
						"qty": 2,
						"rate": 200,
						"course": "Main Course",
						"special_instructions": "no pickles",
					}
				],
			}
		)
		return frappe.get_all("RMS KDS Ticket", filters={"order": result["order_id"]}, pluck="name")

	def test_kitchen_chit_carries_the_item_and_its_note_but_no_prices(self):
		"""A cook needs the dish and the modifier legible across a hot line. A price on a
		chit is noise at best, and at worst gets handed to a guest."""
		# Fire first, then take the station the burger actually routed to — guessing a
		# station couples this test to the routing rules it is not trying to check.
		tickets = self._fire_order()
		self.assertTrue(tickets, "firing the order produced no KDS ticket")
		ticket = tickets[0]
		station = frappe.db.get_value("RMS KDS Ticket", ticket, "station")

		fake = FakePrinter()
		self._printer(
			fake.host,
			fake.port,
			printer_name="Kitchen 1",
			purpose="Kitchen",
			kds_station=station,
		)

		result = printing.print_ticket_on_fire(ticket)
		fake.close()

		self.assertTrue(result["printed"], result.get("error"))
		text = fake.received.decode("cp1252", errors="replace")

		self.assertIn("Burger", text)
		self.assertIn("no pickles", text)
		self.assertIn("2 x", text)
		self.assertNotIn("200.00", text)

	def test_a_second_round_chit_says_so(self):
		"""A chit that reads like a fresh order gets the whole table re-cooked. URY stamps
		its KOT `type` for the same reason; ours is keyed on an earlier fire existing."""
		tickets = self._fire_order()
		order = frappe.db.get_value("RMS KDS Ticket", tickets[0], "order")
		station = frappe.db.get_value("RMS KDS Ticket", tickets[0], "station")

		pos.add_order_items(
			order,
			[{"item_code": BURGER, "qty": 1, "rate": 200, "course": "Main Course"}],
			idempotency_key=frappe.generate_hash(length=12),
		)
		later = frappe.get_all(
			"RMS KDS Ticket",
			filters={"order": order, "name": ("not in", tickets)},
			pluck="name",
		)
		self.assertTrue(later, "adding a round produced no second ticket")

		fake = FakePrinter()
		self._printer(fake.host, fake.port, printer_name="Kitchen 1", purpose="Kitchen", kds_station=station)
		printing.print_ticket_on_fire(later[0])
		fake.close()

		self.assertIn("ALREADY SERVING", fake.received.decode("cp1252", errors="replace"))

	def test_the_first_chit_of_an_order_is_not_marked_as_a_later_round(self):
		"""One fire writes a ticket per station at the same instant; none of them is a
		second round, so the marker must key on the fire and not on row order."""
		tickets = self._fire_order()
		station = frappe.db.get_value("RMS KDS Ticket", tickets[0], "station")

		fake = FakePrinter()
		self._printer(fake.host, fake.port, printer_name="Kitchen 1", purpose="Kitchen", kds_station=station)
		printing.print_ticket_on_fire(tickets[0])
		fake.close()

		self.assertNotIn("ALREADY SERVING", fake.received.decode("cp1252", errors="replace"))

	def test_a_station_with_no_printer_enqueues_nothing(self):
		"""A kitchen running on KDS screens alone must not fill the worker queue with
		jobs that do nothing."""
		station = frappe.db.get_value("RMS KDS Station", {"outlet": self.outlet, "is_active": 1}, "name")

		enqueued = []
		original = frappe.enqueue
		frappe.enqueue = lambda *a, **kw: enqueued.append((a, kw))
		try:
			printing.queue_ticket_print("dummy-ticket", self.outlet, station)
		finally:
			frappe.enqueue = original

		self.assertEqual(enqueued, [])
