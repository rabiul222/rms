# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Daily sales summary with tender breakdown — FR-15-001."""

import frappe
from frappe import _
from frappe.utils import flt


def execute(filters=None):
	filters = frappe._dict(filters or {})
	_validate(filters)

	rows = _get_sales(filters)
	tenders = _get_tenders(filters)
	modes = sorted({mode for by_mode in tenders.values() for mode in by_mode})

	for row in rows:
		for mode in modes:
			row[frappe.scrub(mode)] = flt(tenders.get(_key(row), {}).get(mode))

	return _columns(modes), rows


def _validate(filters):
	if not filters.get("outlet"):
		frappe.throw(_("Select an outlet."))

	if not frappe.has_permission("RMS Restaurant Outlet", doc=filters.outlet):
		raise frappe.PermissionError


def _key(row):
	return (row["posting_date"], row["order_type"])


def _conditions(filters):
	conditions = ["o.outlet = %(outlet)s", "o.docstatus = 1"]
	if filters.get("from_date"):
		conditions.append("DATE(o.order_time) >= %(from_date)s")
	if filters.get("to_date"):
		conditions.append("DATE(o.order_time) <= %(to_date)s")
	if filters.get("shift_session"):
		conditions.append("o.shift_session = %(shift_session)s")
	if filters.get("order_type"):
		conditions.append("o.order_type = %(order_type)s")
	return " AND ".join(conditions)


def _get_sales(filters):
	return frappe.db.sql(  # nosemgrep - interpolates hardcoded identifiers only; every value is bound
		f"""
		SELECT
			DATE(o.order_time) AS posting_date,
			o.order_type,
			COUNT(o.name) AS order_count,
			SUM(o.guest_count) AS guests,
			SUM(o.total_qty) AS items_sold,
			SUM(o.net_total) AS net_total,
			SUM(o.service_charge_amount) AS service_charge,
			SUM(o.discount_amount) AS discount,
			SUM(o.tax_amount) AS tax,
			SUM(o.grand_total) AS grand_total,
			SUM(o.grand_total) / COUNT(o.name) AS average_ticket
		FROM `tabRMS Order` o
		WHERE {_conditions(filters)}
		GROUP BY DATE(o.order_time), o.order_type
		ORDER BY posting_date DESC, o.order_type
		""",
		filters,
		as_dict=True,
	)


def _get_tenders(filters):
	"""Tender totals keyed by (date, order_type) so they line up with the sales rows."""
	rows = frappe.db.sql(  # nosemgrep - interpolates hardcoded identifiers only; every value is bound
		f"""
		SELECT
			DATE(o.order_time) AS posting_date,
			o.order_type,
			p.mode_of_payment AS mode,
			SUM(p.amount) AS amount
		FROM `tabRMS Order Payment` p
		INNER JOIN `tabRMS Order` o ON o.name = p.parent
		WHERE {_conditions(filters)}
		GROUP BY DATE(o.order_time), o.order_type, p.mode_of_payment
		""",
		filters,
		as_dict=True,
	)

	out = {}
	for row in rows:
		out.setdefault((row.posting_date, row.order_type), {})[row.mode] = flt(row.amount)

	return out


def _columns(modes):
	columns = [
		{"fieldname": "posting_date", "label": _("Date"), "fieldtype": "Date", "width": 100},
		{"fieldname": "order_type", "label": _("Order Type"), "fieldtype": "Data", "width": 110},
		{"fieldname": "order_count", "label": _("Orders"), "fieldtype": "Int", "width": 80},
		{"fieldname": "guests", "label": _("Guests"), "fieldtype": "Int", "width": 80},
		{"fieldname": "items_sold", "label": _("Items"), "fieldtype": "Float", "width": 80},
		{"fieldname": "net_total", "label": _("Net Sales"), "fieldtype": "Currency", "width": 120},
		{
			"fieldname": "service_charge",
			"label": _("Service Charge"),
			"fieldtype": "Currency",
			"width": 120,
		},
		{"fieldname": "discount", "label": _("Discount"), "fieldtype": "Currency", "width": 110},
		{"fieldname": "tax", "label": _("Tax"), "fieldtype": "Currency", "width": 100},
		{
			"fieldname": "grand_total",
			"label": _("Gross Sales"),
			"fieldtype": "Currency",
			"width": 130,
		},
		{
			"fieldname": "average_ticket",
			"label": _("Avg Ticket"),
			"fieldtype": "Currency",
			"width": 110,
		},
	]

	# One column per tender actually used in the period, rather than a fixed set.
	for mode in modes:
		columns.append(
			{
				"fieldname": frappe.scrub(mode),
				"label": _(mode),
				"fieldtype": "Currency",
				"width": 110,
			}
		)

	return columns
