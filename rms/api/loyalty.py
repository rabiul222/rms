# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Guest loyalty (FR-11) — a thin skin over ERPNext's Loyalty Program.

RMS deliberately owns none of this. ERPNext already models programs, tiers, collection
rules and point expiry, and ``Sales Invoice`` already writes ``Loyalty Point Entry`` rows
and the redemption GL on submit. Re-implementing any of it would put points and money in
two places that could disagree.

What RMS adds is the two things ERPNext leaves to the client:

* **Accrual.** ``Sales Invoice.make_loyalty_point_entry`` is gated on ``loyalty_program``
  being set, and nothing server-side sets it — stock ERPNext fills it in from
  ``sales_invoice.js`` when a user picks a customer in the Desk form. Our POS builds the
  invoice in Python, so without :func:`apply_loyalty` no points would ever be earned.
* **Redemption limits.** A cashier needs to know, before taking money, how many points
  the guest may actually spend on *this* bill.
"""

import frappe
from erpnext.accounts.doctype.loyalty_program.loyalty_program import (
	get_loyalty_program_details_with_points,
)
from frappe import _
from frappe.utils import cint, flt


def get_program(customer, company):
	"""The customer's loyalty program, or None.

	Never throws. A guest with no card is the common case at a restaurant till, and
	ERPNext's own helper raises for it.
	"""
	if not customer:
		return None

	program = frappe.db.get_value("Customer", customer, "loyalty_program")
	if not program:
		return None

	# A program is scoped to one company; redeeming across companies is rejected by
	# ERPNext at submit, so filter it out here rather than offering it and failing later.
	if frappe.db.get_value("Loyalty Program", program, "company") not in (None, "", company):
		return None

	return program


@frappe.whitelist()
def get_customer_loyalty(customer: str | None, company: str, payable: float = 0):
	"""Points balance for a guest, and what they may spend on a bill of ``payable``.

	Returns ``{"enrolled": False}`` rather than throwing when the guest has no program,
	so the POS can call this for every customer without special-casing.

	``customer`` is deliberately nullable: a walk-in has no Customer record at all, and the
	POS calls this on every sale. Frappe validates these hints at runtime with pydantic, so
	narrowing this to ``str`` turns an anonymous sale into a `FrappeTypeError`.
	"""
	program = get_program(customer, company)
	if not program:
		return {"enrolled": False}

	details = get_loyalty_program_details_with_points(
		customer, loyalty_program=program, company=company, silent=True
	)

	points = cint(details.get("loyalty_points"))
	factor = flt(details.get("conversion_factor")) or 1.0

	# Two ceilings apply: the points the guest holds, and the value of the bill. ERPNext
	# rejects a redemption worth more than the total, which at a POS would mean a failed
	# sale after the guest has already agreed to pay.
	affordable = cint(flt(payable) / factor) if flt(payable) else points

	return {
		"enrolled": True,
		"loyalty_program": program,
		"tier_name": details.get("tier_name"),
		"loyalty_points": points,
		"conversion_factor": factor,
		"points_value": flt(points * factor),
		"max_redeemable_points": max(0, min(points, affordable)),
		"expiry_duration": details.get("expiry_duration"),
	}


def resolve_redemption(customer, company, points, payable):
	"""Validate a redemption request and return ``(points, amount)``.

	Raises rather than silently trimming: a cashier who typed 500 points must be told
	the guest only has 300, not quietly charged for the difference.
	"""
	points = cint(points)
	if points <= 0:
		return 0, 0.0

	balance = get_customer_loyalty(customer, company, payable=payable)
	if not balance.get("enrolled"):
		frappe.throw(_("{0} is not enrolled in a loyalty program.").format(customer or _("This guest")))

	if points > balance["loyalty_points"]:
		frappe.throw(
			_("Only {0} points are available; {1} were requested.").format(balance["loyalty_points"], points)
		)

	if points > balance["max_redeemable_points"]:
		frappe.throw(
			_("At most {0} points can be redeemed against a bill of {1}.").format(
				balance["max_redeemable_points"], flt(payable)
			)
		)

	return points, flt(points * balance["conversion_factor"])


def apply_loyalty(invoice, rms_order):
	"""Set the loyalty fields on a Sales Invoice built by the POS.

	Called from :func:`rms.api.pos.create_sales_invoice_from_rms_order` before insert.
	Sets the program on every invoice for an enrolled guest so points accrue, and the
	redemption fields only when the cashier actually redeemed.
	"""
	program = get_program(invoice.customer, invoice.company)
	if not program:
		return

	invoice.loyalty_program = program

	points = cint(rms_order.get("loyalty_points_redeemed"))
	if not points:
		return

	accounts = frappe.db.get_value(
		"Loyalty Program", program, ["expense_account", "cost_center"], as_dict=True
	)
	if not accounts.expense_account:
		frappe.throw(
			_(
				"Loyalty Program {0} has no expense account, so redeemed points cannot be "
				"posted. Set one before redeeming."
			).format(program)
		)

	invoice.redeem_loyalty_points = 1
	invoice.loyalty_points = points
	invoice.loyalty_redemption_account = accounts.expense_account
	invoice.loyalty_redemption_cost_center = accounts.cost_center or invoice.cost_center
