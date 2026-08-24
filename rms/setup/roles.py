# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""RMS role definitions.

These roles are referenced by the permission blocks of every RMS DocType, so they
must exist *before* the DocTypes are synced. They are therefore created from a
`pre_model_sync` patch as well as from `after_install`.
"""

import frappe

RMS_ROLES = [
	{
		"role_name": "RMS Manager",
		"desk_access": 1,
		"description": "Outlet general manager. Full control of outlet masters, shift "
		"close approval, voids and discounts.",
	},
	{
		"role_name": "RMS Cashier",
		"desk_access": 1,
		"description": "Operates the POS, opens and closes shift sessions, settles payments.",
	},
	{
		"role_name": "RMS Waiter",
		"desk_access": 1,
		"description": "Takes dine-in orders, fires courses, transfers tables.",
	},
	{
		"role_name": "RMS Kitchen Staff",
		"desk_access": 1,
		"description": "Views the Kitchen Display System and updates item preparation status.",
	},
]


def create_rms_roles():
	"""Idempotently create the RMS roles."""
	for role in RMS_ROLES:
		if frappe.db.exists("Role", role["role_name"]):
			continue

		doc = frappe.new_doc("Role")
		doc.update(role)
		doc.insert(ignore_permissions=True)
