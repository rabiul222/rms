# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Shift session (day open / day close) endpoints — BP-09, SRS.md §4.1."""

import json

import frappe
from frappe import _
from frappe.utils import flt

from rms.api.pos import _check_outlet_access, get_active_shift


def _parse(payload):
	if isinstance(payload, str):
		return json.loads(payload)
	return payload


@frappe.whitelist()
def open_shift(outlet: str, opening_float_cash: float = 0):
	"""Open a cash drawer session. One open shift per user per outlet."""
	_check_outlet_access(outlet)

	existing = get_active_shift(outlet)
	if existing:
		frappe.throw(_("You already have an open shift ({0}) at this outlet.").format(existing.name))

	shift = frappe.new_doc("RMS POS Shift Session")
	shift.update(
		{
			"outlet": outlet,
			"user": frappe.session.user,
			"opening_float_cash": flt(opening_float_cash),
		}
	)
	shift.insert()
	shift.submit()

	return {
		"status": "success",
		"shift": shift.name,
		"opening_time": shift.opening_time,
		"opening_float_cash": flt(shift.opening_float_cash),
	}


@frappe.whitelist()
def close_shift(
	shift: str,
	counted_cash: float = 0,
	payment_counts: str | dict | None = None,
	closing_notes: str | None = None,
):
	"""Z-report: reconcile tenders, record variance, lock the shift."""
	doc = frappe.get_doc("RMS POS Shift Session", shift)
	_check_outlet_access(doc.outlet)

	if doc.user != frappe.session.user and "RMS Manager" not in frappe.get_roles():
		raise frappe.PermissionError(_("Only {0} or an RMS Manager may close this shift.").format(doc.user))

	_block_unsettled_orders(doc)

	doc.close_shift(
		counted_cash=flt(counted_cash),
		payment_counts=_parse(payment_counts) or {},
		closing_notes=closing_notes,
	)

	post_cash_variance_entry(doc)

	return get_shift_report(doc.name)


def _block_unsettled_orders(shift):
	"""A shift cannot close over orders that were never paid (BG-04)."""
	open_orders = frappe.get_all(
		"RMS Order",
		filters={
			"shift_session": shift.name,
			"docstatus": 1,
			"status": ("not in", ("Paid", "Cancelled")),
		},
		pluck="name",
	)

	if open_orders:
		frappe.throw(
			_("Take payment on these orders, or cancel them, before closing the shift: {0}").format(
				", ".join(open_orders)
			)
		)


def post_cash_variance_entry(shift):
	"""Post an over/short Journal Entry to the outlet's variance account (FR-16-002)."""
	variance = flt(shift.cash_variance)
	if not variance:
		return None

	outlet = frappe.get_cached_doc("RMS Restaurant Outlet", shift.outlet)
	if not outlet.cash_variance_account:
		frappe.msgprint(
			_(
				"Cash variance of {0} was recorded on shift {1} but not posted: "
				"outlet {2} has no Cash Variance Account set."
			).format(variance, shift.name, outlet.name),
			indicator="orange",
			alert=True,
		)
		return None

	cash_account = frappe.db.get_value(
		"POS Profile", outlet.pos_profile, "payments"
	) and _get_pos_cash_account(outlet.pos_profile)

	if not cash_account:
		frappe.msgprint(
			_("Cash variance not posted: no cash account found on POS Profile {0}.").format(
				outlet.pos_profile
			),
			indicator="orange",
			alert=True,
		)
		return None

	entry = frappe.new_doc("Journal Entry")
	entry.update(
		{
			"voucher_type": "Journal Entry",
			"company": outlet.company,
			"posting_date": shift.closing_time,
			"user_remark": _("Cash variance for RMS shift {0}").format(shift.name),
		}
	)

	# A positive variance means the drawer held more than expected: cash is debited
	# and the variance account credited. A shortage is the mirror image.
	entry.append(
		"accounts",
		{
			"account": cash_account,
			"debit_in_account_currency": variance if variance > 0 else 0,
			"credit_in_account_currency": -variance if variance < 0 else 0,
			"cost_center": outlet.cost_center,
		},
	)
	entry.append(
		"accounts",
		{
			"account": outlet.cash_variance_account,
			"debit_in_account_currency": -variance if variance < 0 else 0,
			"credit_in_account_currency": variance if variance > 0 else 0,
			"cost_center": outlet.cost_center,
		},
	)

	entry.flags.ignore_permissions = True
	entry.insert()
	entry.submit()

	shift.db_set("closing_notes", f"{shift.closing_notes or ''}\nVariance JE: {entry.name}".strip())
	return entry.name


def _get_pos_cash_account(pos_profile):
	row = frappe.get_all(
		"POS Payment Method",
		filters={"parent": pos_profile},
		fields=["mode_of_payment"],
		order_by="idx asc",
		limit=1,
	)
	if not row:
		return None

	company = frappe.db.get_value("POS Profile", pos_profile, "company")
	return frappe.db.get_value(
		"Mode of Payment Account",
		{"parent": row[0].mode_of_payment, "company": company},
		"default_account",
	)


@frappe.whitelist()
def get_shift_report(shift: str):
	"""X-report (mid-shift, non-locking) and Z-report (post-close) payload."""
	doc = frappe.get_doc("RMS POS Shift Session", shift)
	_check_outlet_access(doc.outlet)

	expected = doc.get_expected_tenders()

	return {
		"shift": doc.name,
		"outlet": doc.outlet,
		"user": doc.user,
		"status": doc.status,
		"opening_time": doc.opening_time,
		"closing_time": doc.closing_time,
		"opening_float_cash": flt(doc.opening_float_cash),
		"order_count": expected["order_count"],
		"total_sales": expected["total_sales"],
		"tenders": expected["by_mode"],
		"expected_cash": flt(doc.expected_cash) or flt(doc.opening_float_cash) + expected["cash_sales"],
		"counted_cash": flt(doc.counted_cash),
		"cash_variance": flt(doc.cash_variance),
		"is_locked": doc.status == "Closed",
		"order_types": frappe.db.sql(
			"""
			SELECT order_type, COUNT(name) AS order_count, SUM(grand_total) AS total
			FROM `tabRMS Order`
			WHERE shift_session = %(shift)s AND docstatus = 1
			GROUP BY order_type
			""",
			{"shift": doc.name},
			as_dict=True,
		),
	}
