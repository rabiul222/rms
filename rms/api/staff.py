# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Staff clock-in, clock-out and tip pooling — FR-10."""

from datetime import date, datetime

import frappe
from frappe import _
from frappe.utils import add_to_date, flt, get_datetime, now_datetime

from rms.api.pos import _check_outlet_access
from rms.rms.doctype.rms_staff_shift.rms_staff_shift import get_labour_cost, get_open_shift


@frappe.whitelist()
def clock_in(
	outlet: str,
	staff_role: str = "Server",
	user: str | None = None,
	hourly_rate: float | None = None,
	employee: str | None = None,
):
	"""Start a staff shift. One open shift per person per outlet."""
	_check_outlet_access(outlet)

	user = user or frappe.session.user
	if user != frappe.session.user and "RMS Manager" not in frappe.get_roles():
		raise frappe.PermissionError(_("Only an RMS Manager may clock in another user."))

	doc = frappe.new_doc("RMS Staff Shift")
	doc.update(
		{
			"outlet": outlet,
			"user": user,
			"employee": employee,
			"staff_role": staff_role,
			"hourly_rate": flt(hourly_rate),
			"clock_in": now_datetime(),
		}
	)
	doc.insert()

	return {
		"status": "success",
		"shift": doc.name,
		"user": doc.user,
		"clock_in": doc.clock_in,
		"staff_role": doc.staff_role,
	}


@frappe.whitelist()
def clock_out(outlet: str | None = None, shift: str | None = None, user: str | None = None):
	"""End a staff shift, by name or by whoever is currently on duty."""
	if shift:
		doc = frappe.get_doc("RMS Staff Shift", shift)
	else:
		if not outlet:
			frappe.throw(_("Provide either a shift or an outlet."))

		open_shift = get_open_shift(outlet, user)
		if not open_shift:
			frappe.throw(_("{0} is not clocked in.").format(user or frappe.session.user))

		doc = frappe.get_doc("RMS Staff Shift", open_shift.name)

	_check_outlet_access(doc.outlet)

	if doc.user != frappe.session.user and "RMS Manager" not in frappe.get_roles():
		raise frappe.PermissionError(_("Only an RMS Manager may clock out another user."))

	doc.clock_out_now()

	return {
		"status": "success",
		"shift": doc.name,
		"hours_worked": flt(doc.hours_worked),
		"labour_cost": flt(doc.labour_cost),
	}


@frappe.whitelist()
def get_on_duty(outlet: str):
	"""Everyone currently clocked in, longest on the floor first."""
	_check_outlet_access(outlet)

	rows = frappe.get_all(
		"RMS Staff Shift",
		filters={"outlet": outlet, "status": "Clocked In"},
		fields=["name", "user", "staff_role", "clock_in", "pos_shift_session"],
		order_by="clock_in asc",
	)

	now = now_datetime()
	for row in rows:
		row["hours_so_far"] = flt(frappe.utils.time_diff_in_hours(now, get_datetime(row.clock_in)), 2)

	return rows


@frappe.whitelist()
def get_my_status(outlet: str):
	"""Whether the current user is on the clock — drives the POS button state."""
	_check_outlet_access(outlet)

	shift = get_open_shift(outlet)
	return {"clocked_in": bool(shift), "shift": shift}


# ------------------------------------------------------------------- tips ---


@frappe.whitelist()
def create_tip_pool(
	outlet: str,
	from_datetime: str | datetime,
	to_datetime: str | datetime,
	distribution_method: str = "Hours Worked",
):
	"""Build a draft pool over a window. Nothing is paid until it is distributed."""
	_check_outlet_access(outlet)

	doc = frappe.new_doc("RMS Tip Pool")
	doc.update(
		{
			"outlet": outlet,
			"from_datetime": get_datetime(from_datetime),
			"to_datetime": get_datetime(to_datetime),
			"distribution_method": distribution_method,
		}
	)
	doc.insert()

	return _pool_result(doc)


@frappe.whitelist()
def distribute_tip_pool(pool: str):
	doc = frappe.get_doc("RMS Tip Pool", pool)
	_check_outlet_access(doc.outlet)

	if "RMS Manager" not in frappe.get_roles() and "System Manager" not in frappe.get_roles():
		raise frappe.PermissionError(_("Only an RMS Manager may distribute tips."))

	doc.distribute()
	return _pool_result(doc)


def _pool_result(doc):
	return {
		"status": "success",
		"pool": doc.name,
		"pool_status": doc.status,
		"collected_tips": flt(doc.collected_tips),
		"total_distributed": flt(doc.total_distributed),
		"entries": [
			{
				"user": e.user,
				"staff_role": e.staff_role,
				"hours_worked": flt(e.hours_worked),
				"share_percentage": flt(e.share_percentage),
				"tip_amount": flt(e.tip_amount),
			}
			for e in doc.entries
		],
	}


# ------------------------------------------------------------- prime cost ---


@frappe.whitelist()
def get_prime_cost(outlet: str, from_date: str | date, to_date: str | date):
	"""Food cost + labour cost against sales — the restaurant's headline metric.

	Prime cost above roughly 65% of sales is the conventional danger line.
	"""
	_check_outlet_access(outlet)

	start = get_datetime(f"{from_date} 00:00:00")
	end = get_datetime(f"{to_date} 23:59:59")

	sales = frappe.db.sql(
		"""
		SELECT SUM(grand_total) AS revenue, COUNT(name) AS orders
		FROM `tabRMS Order`
		WHERE outlet = %(outlet)s AND docstatus = 1
		  AND order_time BETWEEN %(start)s AND %(end)s
		""",
		{"outlet": outlet, "start": start, "end": end},
		as_dict=True,
	)
	revenue = flt(sales[0].revenue) if sales else 0.0

	food = frappe.db.sql(
		"""
		SELECT SUM(sed.amount) AS cost
		FROM `tabStock Entry Detail` sed
		INNER JOIN `tabStock Entry` se ON se.name = sed.parent
		INNER JOIN `tabRMS Order` o ON o.name = se.rms_order
		WHERE se.docstatus = 1 AND o.outlet = %(outlet)s
		  AND se.posting_date BETWEEN %(from_date)s AND %(to_date)s
		""",
		{"outlet": outlet, "from_date": from_date, "to_date": to_date},
		as_dict=True,
	)
	food_cost = flt(food[0].cost) if food else 0.0

	labour = get_labour_cost(outlet, start, end)
	prime = food_cost + labour["cost"]

	def pct(value):
		return (value / revenue * 100) if revenue else 0.0

	return {
		"outlet": outlet,
		"from_date": from_date,
		"to_date": to_date,
		"revenue": revenue,
		"orders": sales[0].orders if sales else 0,
		"food_cost": food_cost,
		"food_cost_percentage": pct(food_cost),
		"labour_cost": labour["cost"],
		"labour_hours": labour["hours"],
		"labour_cost_percentage": pct(labour["cost"]),
		"prime_cost": prime,
		"prime_cost_percentage": pct(prime),
		"is_healthy": pct(prime) <= 65 if revenue else None,
	}


@frappe.whitelist()
def get_labour_summary(
	outlet: str,
	from_datetime: str | datetime | None = None,
	to_datetime: str | datetime | None = None,
):
	"""Hours and cost per person for a window, for timesheet export (INT-06)."""
	_check_outlet_access(outlet)

	start = get_datetime(from_datetime) if from_datetime else add_to_date(now_datetime(), days=-7)
	end = get_datetime(to_datetime) if to_datetime else now_datetime()

	return frappe.db.sql(
		"""
		SELECT user, staff_role,
			COUNT(name) AS shifts,
			SUM(hours_worked) AS hours,
			SUM(labour_cost) AS labour_cost,
			SUM(tip_share) AS tips
		FROM `tabRMS Staff Shift`
		WHERE outlet = %(outlet)s AND status = 'Clocked Out'
		  AND clock_in BETWEEN %(start)s AND %(end)s
		GROUP BY user, staff_role
		ORDER BY hours DESC
		""",
		{"outlet": outlet, "start": start, "end": end},
		as_dict=True,
	)
