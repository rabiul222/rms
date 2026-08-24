# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Thermal printing and the cash drawer — FR-19-001, FR-19-002.

Transport is a plain TCP socket to the printer on port 9100, which is what every network
ESC/POS printer speaks. No ``pycups``, no QZ Tray browser plugin, no dependency beyond the
standard library — see :mod:`rms.printing.escpos` for why the alternatives were rejected.

**Printing must never be able to lose a sale.** Every entry point here is best-effort: it
reports what happened and does not raise into the payment path. A printer that is off,
unplugged, jammed or simply missing is a normal Tuesday, and the correct response is a
warning plus a browser-print fallback — never a failed settlement for an order whose money
is already in the drawer.
"""

import socket

import frappe
from frappe import _
from frappe.utils import cint, flt

from rms.printing.escpos import (
	BOLD_OFF,
	BOLD_ON,
	SIZE_DOUBLE,
	SIZE_NORMAL,
	Receipt,
	kick_drawer,
)

#: Fallback when RMS Printer leaves the width blank. 80mm at Font A is 48 columns on the
#: common heads; 58mm is 32. Erring wide would wrap, so this matches the field default.
DEFAULT_WIDTH = 48

#: Test-print ruler length. Wider than any head we support on purpose — the point is to
#: see *where* it wraps.
RULER_WIDTH = 64


def _send(printer, payload):
	"""Write raw bytes to the printer. Returns ``(ok, error)``, never raises.

	Kept deliberately dumb: open, write, close. Thermal printers hold no session and give
	no acknowledgement, so a successful write means "the bytes left the server", not "paper
	came out". Callers must not imply more than that.
	"""
	address = (printer.host, cint(printer.port) or 9100)
	timeout = flt(printer.timeout) or 5

	try:
		with socket.create_connection(address, timeout=timeout) as sock:
			sock.sendall(payload)
		return True, None
	except OSError as exc:
		# Covers refused, unreachable, timed out and reset — all the same to a cashier.
		return False, str(exc)


def get_printer(outlet, purpose="Receipt", station=None):
	"""The active printer for this outlet, or None when none is configured.

	Returning None rather than throwing is deliberate: an outlet with no thermal printer
	is a supported configuration that falls back to the browser print dialog.
	"""
	filters = {"outlet": outlet, "purpose": purpose, "is_active": 1}
	if purpose == "Kitchen" and station:
		filters["kds_station"] = station

	name = frappe.db.get_value("RMS Printer", filters, "name")
	return frappe.get_cached_doc("RMS Printer", name) if name else None


# ------------------------------------------------------------------ renderers ---


def render_receipt(order, printer):
	"""The 80mm guest receipt, mirroring the RMS Thermal Receipt print format."""
	outlet = frappe.get_cached_doc("RMS Restaurant Outlet", order.outlet)
	currency = outlet.currency or frappe.db.get_value("Company", outlet.company, "default_currency")
	money = lambda amount: frappe.utils.fmt_money(flt(amount), currency=currency)  # noqa: E731

	r = Receipt(width=cint(printer.chars_per_line) or DEFAULT_WIDTH, codepage=printer.codepage or "cp1252")

	r.center(outlet.outlet_name, bold=True, double=True)
	r.center(outlet.company)
	r.rule()

	r.columns(_("Order"), order.name)
	r.columns(_("Date"), frappe.utils.format_datetime(order.order_time))
	r.columns(_("Type"), _(order.order_type))
	if order.dining_table:
		table_no = frappe.db.get_value("RMS Dining Table", order.dining_table, "table_number")
		r.columns(_("Table"), str(table_no))
	if order.guest_count:
		r.columns(_("Guests"), str(order.guest_count))
	r.rule()

	for item in order.items:
		if item.is_voided:
			continue

		r.columns(item.item_name or item.item_code, money(item.amount))
		r.text(f"  {flt(item.qty):g} x {money(item.rate)}")

		for mod in order.item_modifiers:
			if mod.item_row_idx != item.idx:
				continue
			r.columns(f"  + {mod.modifier_name or mod.modifier_item}", money(mod.amount))

		if item.special_instructions:
			r.wrapped(f"* {item.special_instructions}", indent=2)

	r.rule()
	r.columns(_("Net Total"), money(order.net_total))
	if flt(order.service_charge_amount):
		r.columns(_("Service Charge"), money(order.service_charge_amount))
	if flt(order.discount_amount):
		r.columns(_("Discount"), f"-{money(order.discount_amount)}")
	if flt(order.tax_amount):
		r.columns(_("Tax"), money(order.tax_amount))
	if flt(order.loyalty_amount):
		r.columns(_("Loyalty Points"), f"-{money(order.loyalty_amount)}")
	if flt(order.tip_amount):
		r.columns(_("Tip"), money(order.tip_amount))

	r.rule("=")
	r.columns(_("TOTAL"), money(order.get_total_payable()), bold=True)
	r.rule("=")

	for payment in order.payments:
		r.columns(payment.mode_of_payment, money(payment.amount))
	if flt(order.change_amount):
		r.columns(_("Change"), money(order.change_amount))

	if order.sales_invoice:
		r.feed()
		r.center(f"{_('Invoice')}: {order.sales_invoice}")

	r.feed()
	r.center(_("Thank you!"))
	return r


def render_kitchen_ticket(ticket, printer):
	"""The kitchen chit. Large, sparse, and carrying no prices — a cook needs the item and
	the modifier legible across a hot line, and nothing else."""
	r = Receipt(width=cint(printer.chars_per_line) or DEFAULT_WIDTH, codepage=printer.codepage or "cp1252")

	station_name = frappe.db.get_value("RMS KDS Station", ticket.station, "station_name") or ticket.station
	r.center(station_name, bold=True, double=True)
	if ticket.course:
		r.center(_(ticket.course))

	# A later round must not read as a fresh order, or the whole table gets re-cooked.
	# Keyed on fired_at, not creation: one fire writes several tickets across stations
	# and they all share the fire's timestamp, so only an *earlier fire* counts.
	if _is_later_round(ticket):
		r.center(_("** ADDED TO A TABLE ALREADY SERVING **"), bold=True)

	r.rule("=")

	if ticket.dining_table:
		table_no = frappe.db.get_value("RMS Dining Table", ticket.dining_table, "table_number")
		# Double size: the table number is read from across a hot line, not held in hand.
		r.raw(SIZE_DOUBLE).text(f"{_('TABLE')} {table_no}").raw(SIZE_NORMAL)
	else:
		r.columns(_("Type"), _(ticket.order_type or ""))

	r.columns(_("Order"), ticket.order)
	r.columns(_("Fired"), frappe.utils.format_datetime(ticket.fired_at))
	r.rule("=")

	for item in ticket.items:
		r.raw(BOLD_ON).text(f"{flt(item.qty):g} x {item.item_name or item.item_code}").raw(BOLD_OFF)
		if item.modifier_summary:
			r.wrapped(f"+ {item.modifier_summary}", indent=4)
		if item.special_instructions:
			r.wrapped(f"** {item.special_instructions}", indent=4)
		r.rule()

	r.center(ticket.name)
	return r


def _is_later_round(ticket):
	"""Whether this order already sent something to a pass before this fire."""
	if not ticket.fired_at:
		return False

	return bool(
		frappe.db.count("RMS KDS Ticket", {"order": ticket.order, "fired_at": ("<", ticket.fired_at)})
	)


# ------------------------------------------------------------------ endpoints ---


@frappe.whitelist()
def print_receipt(order: str, open_drawer: bool | None = None):
	"""Print a guest receipt, optionally kicking the drawer in the same job.

	Returns ``{"printed": bool, ...}``. A false value is not an error the caller should
	escalate — it means "fall back to the browser dialog".
	"""
	doc = frappe.get_doc("RMS Order", order)
	doc.check_permission("read")

	printer = get_printer(doc.outlet, "Receipt")
	if not printer:
		return {"printed": False, "reason": "no_printer"}

	receipt = render_receipt(doc, printer)

	# One job, so the drawer opens as the paper is cut rather than seconds apart.
	if _wants_drawer(doc, printer, open_drawer):
		receipt.open_drawer(0 if cint(printer.drawer_pin or 2) == 2 else 1)

	receipt.cut()
	ok, error = _send(printer, receipt.bytes())

	if not ok:
		frappe.log_error(title=f"RMS receipt print failed on {printer.name}", message=error)

	return {"printed": ok, "printer": printer.name, "error": error}


def _wants_drawer(order, printer, override):
	"""Open on cash, and only on cash — a card sale that pops the till invites theft."""
	if override is not None:
		return cint(override) and printer.has_cash_drawer

	if not printer.has_cash_drawer:
		return False

	return any(
		frappe.db.get_value("Mode of Payment", p.mode_of_payment, "type") == "Cash" for p in order.payments
	)


@frappe.whitelist()
def print_kitchen_ticket(ticket: str):
	"""Print a chit on the station's own printer, if it has one."""
	doc = frappe.get_doc("RMS KDS Ticket", ticket)
	doc.check_permission("read")
	return _print_ticket(doc)


def _print_ticket(doc):
	printer = get_printer(doc.outlet, "Kitchen", station=doc.station)
	if not printer:
		return {"printed": False, "reason": "no_printer"}

	chit = render_kitchen_ticket(doc, printer)
	chit.cut()
	ok, error = _send(printer, chit.bytes())

	if not ok:
		frappe.log_error(title=f"RMS chit print failed on {printer.name}", message=error)

	return {"printed": ok, "printer": printer.name, "error": error}


def print_ticket_on_fire(ticket):
	"""Background entry point used when an order fires — no permission check.

	Server-triggered, so there is no session user to authorise. Runs in a worker rather
	than inline: a kitchen printer that is off would otherwise add its full socket timeout
	to every order submission, with a queue of guests waiting at the till.
	"""
	doc = frappe.get_doc("RMS KDS Ticket", ticket)
	return _print_ticket(doc)


def queue_ticket_print(ticket_name, outlet, station):
	"""Enqueue a chit, but only when that station actually has a printer.

	Checked here so a kitchen running purely on KDS screens does not fill the worker
	queue with jobs that do nothing.
	"""
	if not get_printer(outlet, "Kitchen", station=station):
		return

	frappe.enqueue(
		"rms.api.printing.print_ticket_on_fire",
		queue="short",
		ticket=ticket_name,
		enqueue_after_commit=True,
	)


@frappe.whitelist()
def open_cash_drawer(outlet: str):
	"""Pop the drawer without printing — for a no-sale, a float drop or a cash count.

	Manager-only and always audited: an unlogged way to open the till is exactly how
	shrinkage happens (EC-20, FR-20-002).
	"""
	if not frappe.has_permission("RMS POS Shift Session", "write"):
		raise frappe.PermissionError(_("You are not allowed to open the cash drawer."))

	printer = get_printer(outlet, "Receipt")
	if not printer or not printer.has_cash_drawer:
		return {"opened": False, "reason": "no_drawer"}

	pin = 0 if cint(printer.drawer_pin or 2) == 2 else 1
	ok, error = _send(printer, kick_drawer(pin))

	frappe.get_doc(
		{
			"doctype": "Comment",
			"comment_type": "Info",
			"reference_doctype": "RMS Restaurant Outlet",
			"reference_name": outlet,
			"content": _("Cash drawer opened manually by {0}").format(frappe.session.user),
		}
	).insert(ignore_permissions=True)

	return {"opened": ok, "printer": printer.name, "error": error}


@frappe.whitelist()
def test_printer(printer: str):
	"""Send an alignment pattern, so a printer can be commissioned without a live sale."""
	doc = frappe.get_doc("RMS Printer", printer)
	doc.check_permission("read")

	r = Receipt(width=cint(doc.chars_per_line) or DEFAULT_WIDTH, codepage=doc.codepage or "cp1252")
	r.center(_("RMS Printer Test"), bold=True, double=True)
	r.center(doc.name)
	r.rule()
	r.columns(_("Characters per line"), str(r.width))

	# Deliberately longer than the configured width, and sent without wrapping: the head
	# wraps it at its *own* width, which is the only way to measure a printer nobody has
	# the datasheet for. Read the last digit on the first line and set the field to it.
	r.text(_("Ruler - set Characters per Line to the last digit on the first line:"))
	r.text("".join(str((column + 1) % 10) for column in range(RULER_WIDTH)))

	r.columns(_("Left"), _("Right"))
	r.wrapped(_("Long lines wrap at the head width so nothing is silently truncated."))

	# Proves the codepage end to end. Anything unprintable here is what a guest's name or
	# a currency symbol will look like on a real receipt.
	r.text(f"{_('Codepage')} {doc.codepage or 'cp1252'}: AaBb 123 £ € ৳ ₹")
	r.rule()

	if doc.has_cash_drawer:
		r.center(_("Drawer pulse sent"))
		r.open_drawer(0 if cint(doc.drawer_pin or 2) == 2 else 1)

	r.cut()
	ok, error = _send(doc, r.bytes())
	return {"printed": ok, "printer": doc.name, "error": error}


# ------------------------------------------------------------------ QR cards ---


@frappe.whitelist()
def table_qr_sheet(outlet: str):
	"""Print-ready QR cards for every active table at an outlet.

	Permission-gated on writing the outlet's tables rather than on reading them: the sheet
	contains every table's ordering token, and anyone holding those can place orders. It is
	closer to a set of keys than to a report.
	"""
	if not frappe.has_permission("RMS Dining Table", "write"):
		raise frappe.PermissionError(_("You are not allowed to print table QR codes."))

	from rms.printing.table_qr import qr_sheet_html

	return qr_sheet_html(outlet)


@frappe.whitelist()
def table_qr(table: str):
	"""SVG for a single table, for a replacement card."""
	if not frappe.has_permission("RMS Dining Table", "write"):
		raise frappe.PermissionError(_("You are not allowed to print table QR codes."))

	from rms.printing.table_qr import table_qr_svg

	return table_qr_svg(table)
