# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Seed the demo outlet the browser suite drives.

Until now this data existed on the dev site only because the Python suite had run and
several of its API calls commit by design. That is a side effect, not a contract: it means
the browser tests cannot run on a site where the Python suite has not, and it silently
couples two suites that should be independent. CI has neither history nor luck, so the
seed has to be something you can ask for.

Everything here delegates to :mod:`rms.tests.fixtures` — the same helpers the Python tests
use, so the two suites cannot drift into describing different restaurants.

	bench --site <site> execute rms.tests.seed_demo.seed

Idempotent: every helper is an ``ensure_*``, so re-running only fills in what is missing.
"""

import frappe

from rms.tests.fixtures import (
	LOYALTY_CUSTOMER,
	close_open_shifts,
	ensure_loyalty_customer,
	ensure_mode_of_payment_account,
	ensure_outlet,
	ensure_stocked_kitchen,
	grant_loyalty_points,
	mark_setup_complete,
)

#: The browser run redeems 50. Grant enough that a re-run without a reset still has a
#: balance — otherwise the second CI run on a warm site fails where the first passed,
#: which is the least debuggable kind of flake.
DEMO_POINTS = 5000


def seed():
	"""Bring a site to the state `rms/tests/browser/pos_flow.mjs` expects."""
	# Before anything else: until this is set, the Desk router sends every route to the
	# setup wizard, so no amount of correct seeding makes the POS page reachable.
	mark_setup_complete()

	outlet = ensure_outlet()
	company = frappe.db.get_value("RMS Restaurant Outlet", outlet, "company")

	ensure_stocked_kitchen(outlet)

	# The POS pre-selects a tender, and an unconfigured one fails settlement at the very
	# end of a sale — the first defect the browser suite ever caught. Give Cash a real
	# account so the default path works.
	ensure_mode_of_payment_account("Cash", company)

	ensure_loyalty_customer(company)
	balance = _points_balance(LOYALTY_CUSTOMER)
	if balance < DEMO_POINTS:
		grant_loyalty_points(LOYALTY_CUSTOMER, company, DEMO_POINTS - balance)

	# A shift left open by an earlier run would make the browser test's "open shift" step
	# fail on a warm site but pass on a cold one.
	close_open_shifts(outlet)

	frappe.db.commit()

	print(f"Seeded {outlet}")
	print(f"  setup      complete={frappe.is_setup_complete()}")
	print(f"  company    {company}")
	print(f"  tables     {_names('RMS Dining Table', {'outlet': outlet})}")
	print(f"  stations   {_names('RMS KDS Station', {'outlet': outlet})}")
	print(f"  member     {LOYALTY_CUSTOMER} ({_points_balance(LOYALTY_CUSTOMER)} pts)")
	return outlet


def _points_balance(customer):
	return (
		frappe.db.sql(
			"""select coalesce(sum(loyalty_points), 0)
			from `tabLoyalty Point Entry` where customer = %s""",
			customer,
		)[0][0]
		or 0
	)


def _names(doctype, filters):
	return ", ".join(sorted(frappe.get_all(doctype, filters=filters, pluck="name"))) or "(none)"
