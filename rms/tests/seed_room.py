# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Seed a realistically sized dining room, in an outlet of its own.

Two test tables cannot tell you whether a floor plan works. Capacity-based table
widths, chair layout, colour density across a busy room and the auto-layout wrap only
show their problems at a realistic count.

It gets a **separate outlet** deliberately. An earlier version seeded into
``_RMS Test Bistro`` and broke two reservation tests, which assert on the whole set of
tables in an outlet — ``get_availability`` is outlet-scoped, so any extra table changes
the answer. Weakening those assertions to make room for a dev convenience would have
been the wrong trade; they check a real contract.

        bench --site <site> execute rms.tests.seed_room.seed

Then pick "_RMS Demo Room" in the outlet selector on the Floor Plan page.
"""

import frappe

from rms.tests.fixtures import (
	ensure_customer,
	ensure_outlet,
	ensure_pos_profile,
	get_company,
	get_warehouse,
)

DEMO_OUTLET = "_RMS Demo Room"
DEMO_AREA = "Dining Room"

#: (number, seats, shape). A believable mix — deuces along the wall, four-tops through
#: the middle, a couple of large rounds for parties.
ROOM = [
	("1", 2, "Square"),
	("2", 2, "Square"),
	("3", 4, "Square"),
	("4", 4, "Round"),
	("5", 4, "Square"),
	("6", 6, "Square"),
	("7", 6, "Round"),
	("8", 2, "Square"),
	("9", 8, "Square"),
	("10", 4, "Round"),
	("11", 10, "Square"),
	("12", 4, "Square"),
	("14", 6, "Round"),
	("15", 2, "Square"),
]


def ensure_demo_outlet():
	# Borrow the company, warehouse and POS profile the standard fixtures already build,
	# rather than standing up a second set of accounting scaffolding.
	ensure_outlet()
	if frappe.db.exists("RMS Restaurant Outlet", DEMO_OUTLET):
		return DEMO_OUTLET

	company = get_company()
	warehouse = get_warehouse(company)
	customer = ensure_customer()

	frappe.get_doc(
		{
			"doctype": "RMS Restaurant Outlet",
			"outlet_name": DEMO_OUTLET,
			"company": company,
			"warehouse": warehouse,
			"default_customer": customer,
			"pos_profile": ensure_pos_profile(company, warehouse, customer),
			"currency": frappe.db.get_value("Company", company, "default_currency"),
			"is_active": 1,
			"auto_submit_sales_invoice": 1,
		}
	).insert(ignore_permissions=True)
	return DEMO_OUTLET


def seed():
	outlet = ensure_demo_outlet()

	area = f"{outlet} - {DEMO_AREA}"
	if not frappe.db.exists("RMS Floor Area", area):
		frappe.get_doc(
			{"doctype": "RMS Floor Area", "area_name": DEMO_AREA, "outlet": outlet, "is_active": 1}
		).insert(ignore_permissions=True)

	created = 0
	for number, seats, shape in ROOM:
		if frappe.db.exists("RMS Dining Table", f"{outlet} - {number}"):
			continue
		frappe.get_doc(
			{
				"doctype": "RMS Dining Table",
				"table_number": number,
				"floor_area": area,
				"seating_capacity": seats,
				"shape": shape,
				"status": "Available",
				"is_active": 1,
			}
		).insert(ignore_permissions=True)
		created += 1

	frappe.db.commit()
	total = frappe.db.count("RMS Dining Table", {"outlet": outlet})
	print(f"Seeded {created} table(s); {outlet} now has {total}.")
	print(f"Open /app/rms-floor and pick '{outlet}' in the outlet selector.")
	return outlet
