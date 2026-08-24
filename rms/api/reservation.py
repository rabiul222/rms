# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Reservations and walk-in waitlist — FR-06, BP-04, EC-07, EC-08."""

from datetime import datetime

import frappe
from frappe import _
from frappe.utils import add_to_date, cint, get_datetime, now_datetime

from rms.api.pos import _check_outlet_access
from rms.rms.doctype.rms_reservation.rms_reservation import (
	BLOCKING_STATUSES,
	get_conflicting_reservation,
)
from rms.rms.doctype.rms_waitlist.rms_waitlist import OPEN_STATUSES, get_queue_position

DEFAULT_DURATION = 90


# ---------------------------------------------------------------- availability ---


@frappe.whitelist()
def get_availability(
	outlet: str,
	reservation_datetime: str | datetime,
	duration_minutes: int | None = None,
	party_size: int = 1,
):
	"""Tables that can seat this party for this window.

	A table is offered when it is active, big enough, and free of any overlapping
	Confirmed/Seated reservation. Tables with a live order are reported separately
	rather than hidden, because a host often needs to book a table that will have
	turned over by then.
	"""
	_check_outlet_access(outlet)

	start = get_datetime(reservation_datetime)
	end = add_to_date(start, minutes=cint(duration_minutes) or DEFAULT_DURATION)
	party_size = cint(party_size) or 1

	tables = frappe.get_all(
		"RMS Dining Table",
		filters={"outlet": outlet, "is_active": 1},
		fields=[
			"name",
			"table_number",
			"floor_area",
			"seating_capacity",
			"status",
			"current_active_order",
		],
		order_by="seating_capacity asc, table_number asc",
	)

	available, occupied, too_small, booked = [], [], [], []

	for table in tables:
		if cint(table.seating_capacity) < party_size:
			too_small.append(table)
			continue

		clash = get_conflicting_reservation(table.name, start, end)
		if clash:
			table["conflict"] = clash
			booked.append(table)
			continue

		if table.current_active_order:
			occupied.append(table)
			continue

		available.append(table)

	return {
		"window": {"from": start, "to": end, "party_size": party_size},
		"available": available,
		"currently_occupied": occupied,
		"already_booked": booked,
		"too_small": too_small,
		"has_availability": bool(available),
	}


# ----------------------------------------------------------------- reservations ---


@frappe.whitelist()
def create_reservation(
	outlet: str,
	guest_name: str,
	contact_mobile: str,
	reservation_datetime: str | datetime,
	party_size: int,
	table: str | None = None,
	duration_minutes: int | None = None,
	email: str | None = None,
	customer: str | None = None,
	special_requests: str | None = None,
	deposit_amount: float = 0,
	confirm: bool = True,
):
	"""Book a table. Overbooking is rejected unless the user is an RMS Manager."""
	_check_outlet_access(outlet)

	doc = frappe.new_doc("RMS Reservation")
	doc.update(
		{
			"outlet": outlet,
			"guest_name": guest_name,
			"contact_mobile": contact_mobile,
			"email": email,
			"customer": customer,
			"reservation_datetime": get_datetime(reservation_datetime),
			"duration_minutes": cint(duration_minutes) or DEFAULT_DURATION,
			"party_size": cint(party_size),
			"dining_table": table,
			"special_requests": special_requests,
			"deposit_amount": deposit_amount,
			"status": "Confirmed" if frappe.parse_json(confirm or "false") else "Draft",
		}
	)
	doc.insert()

	return _reservation_result(doc)


@frappe.whitelist()
def confirm_reservation(reservation: str):
	doc = frappe.get_doc("RMS Reservation", reservation)
	_check_outlet_access(doc.outlet)

	doc.status = "Confirmed"
	doc.save()
	return _reservation_result(doc)


@frappe.whitelist()
def cancel_reservation(reservation: str, reason: str | None = None):
	doc = frappe.get_doc("RMS Reservation", reservation)
	_check_outlet_access(doc.outlet)

	doc.status = "Cancelled"
	doc.cancellation_reason = reason
	doc.save()
	return _reservation_result(doc)


@frappe.whitelist()
def mark_no_show(reservation: str, reason: str | None = None):
	doc = frappe.get_doc("RMS Reservation", reservation)
	_check_outlet_access(doc.outlet)
	doc.mark_no_show(reason=reason)
	return _reservation_result(doc)


@frappe.whitelist()
def seat_reservation(reservation: str, table: str | None = None):
	"""Seat the guest and put the table into service."""
	doc = frappe.get_doc("RMS Reservation", reservation)
	_check_outlet_access(doc.outlet)

	if table:
		doc.dining_table = table

	if not doc.dining_table:
		frappe.throw(_("Assign a table before seating {0}.").format(doc.guest_name))

	occupied_by = frappe.db.get_value("RMS Dining Table", doc.dining_table, "current_active_order")
	if occupied_by:
		frappe.throw(_("Table {0} still has active order {1}.").format(doc.dining_table, occupied_by))

	doc.mark_seated()
	frappe.db.set_value("RMS Dining Table", doc.dining_table, "status", "Occupied")

	return _reservation_result(doc)


@frappe.whitelist()
def get_reservations(
	outlet: str,
	from_datetime: str | datetime | None = None,
	to_datetime: str | datetime | None = None,
	status: str | None = None,
):
	"""Reservation book for a window; defaults to the next 24 hours."""
	_check_outlet_access(outlet)

	start = get_datetime(from_datetime) if from_datetime else now_datetime()
	end = get_datetime(to_datetime) if to_datetime else add_to_date(start, hours=24)

	filters = {
		"outlet": outlet,
		"reservation_datetime": ("between", [start, end]),
	}
	if status:
		filters["status"] = status

	rows = frappe.get_all(
		"RMS Reservation",
		filters=filters,
		fields=[
			"name",
			"guest_name",
			"contact_mobile",
			"party_size",
			"status",
			"reservation_datetime",
			"end_datetime",
			"dining_table as table",
			"floor_area",
			"special_requests",
			"deposit_amount",
			"deposit_received",
		],
		order_by="reservation_datetime asc",
	)

	for row in rows:
		row["table_number"] = (
			frappe.db.get_value("RMS Dining Table", row.table, "table_number") if row.table else None
		)

	return rows


def _reservation_result(doc):
	return {
		"status": "success",
		"reservation": doc.name,
		"reservation_status": doc.status,
		"table": doc.dining_table,
		"reservation_datetime": doc.reservation_datetime,
		"end_datetime": doc.end_datetime,
	}


# --------------------------------------------------------------------- waitlist ---


@frappe.whitelist()
def add_to_waitlist(
	outlet: str,
	guest_name: str,
	party_size: int,
	contact_mobile: str | None = None,
	quoted_wait_minutes: int | None = None,
	notes: str | None = None,
):
	_check_outlet_access(outlet)

	doc = frappe.new_doc("RMS Waitlist")
	doc.update(
		{
			"outlet": outlet,
			"guest_name": guest_name,
			"contact_mobile": contact_mobile,
			"party_size": cint(party_size),
			"quoted_wait_minutes": cint(quoted_wait_minutes),
			"notes": notes,
			"status": "Waiting",
		}
	)
	doc.insert()

	return {
		"status": "success",
		"entry": doc.name,
		"position": get_queue_position(doc.name),
	}


@frappe.whitelist()
def get_waitlist(outlet: str, include_closed: bool = False):
	"""The queue, oldest first, with each party's position."""
	_check_outlet_access(outlet)

	filters = {"outlet": outlet}
	if not frappe.parse_json(include_closed or "false"):
		filters["status"] = ("in", OPEN_STATUSES)

	rows = frappe.get_all(
		"RMS Waitlist",
		filters=filters,
		fields=[
			"name",
			"guest_name",
			"contact_mobile",
			"party_size",
			"status",
			"joined_at",
			"notified_at",
			"quoted_wait_minutes",
			"notes",
		],
		order_by="joined_at asc",
	)

	for position, row in enumerate([r for r in rows if r.status in OPEN_STATUSES], start=1):
		row["position"] = position

	return rows


@frappe.whitelist()
def notify_waitlist_guest(entry: str):
	doc = frappe.get_doc("RMS Waitlist", entry)
	_check_outlet_access(doc.outlet)
	doc.notify_guest()

	return {"status": "success", "entry": doc.name, "entry_status": doc.status}


@frappe.whitelist()
def seat_waitlist_guest(entry: str, table: str):
	doc = frappe.get_doc("RMS Waitlist", entry)
	_check_outlet_access(doc.outlet)

	occupied_by = frappe.db.get_value("RMS Dining Table", table, "current_active_order")
	if occupied_by:
		frappe.throw(_("Table {0} still has active order {1}.").format(table, occupied_by))

	doc.mark_seated(table=table)
	frappe.db.set_value("RMS Dining Table", table, "status", "Occupied")

	return {"status": "success", "entry": doc.name, "table": table}


@frappe.whitelist()
def remove_from_waitlist(entry: str, reason: str | None = None):
	doc = frappe.get_doc("RMS Waitlist", entry)
	_check_outlet_access(doc.outlet)

	doc.status = "Left"
	if reason:
		doc.notes = f"{doc.notes or ''}\n{reason}".strip()
	doc.save()

	return {"status": "success", "entry": doc.name}


# ------------------------------------------------------------------ floor view ---


def get_reservations_for_tables(outlet, tables, horizon_hours=4):
	"""Next upcoming reservation per table, for floor-plan badges."""
	if not tables:
		return {}

	now = now_datetime()
	rows = frappe.get_all(
		"RMS Reservation",
		filters={
			"outlet": outlet,
			"dining_table": ("in", tables),
			"status": ("in", BLOCKING_STATUSES),
			"reservation_datetime": ("between", [now, add_to_date(now, hours=horizon_hours)]),
		},
		fields=["name", "dining_table as table", "guest_name", "party_size", "reservation_datetime"],
		order_by="reservation_datetime asc",
	)

	upcoming = {}
	for row in rows:
		upcoming.setdefault(row.table, row)

	return upcoming
