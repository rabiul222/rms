# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Session boot additions for RMS.

Exists for one reason: a query report's filter `default` is read **synchronously** while
the filter is being constructed, so it cannot await anything. Resolving the outlet in the
report's `onload` instead is a race — Frappe's own mandatory-filter check runs against the
still-empty filter and throws "Filter missing" before the round-trip returns. That race is
not theoretical: it left two of the six RMS reports still dead while the other four came
up, which is exactly the shape of bug that looks like flakiness and gets re-filed forever.

Putting the value in `bootinfo` makes it available at filter-construction time with no
round-trip at all, so there is nothing to race.

Note for anyone changing this: `bootinfo` is a per-user Redis hash and `bench clear-cache`
does not reliably drop it. After editing, run `frappe.cache.delete_key("bootinfo")`
explicitly or you will be reading a stale copy and think this file does nothing.
"""

import frappe


def boot_session(bootinfo):
	"""Attach the outlet RMS screens and reports should default to."""
	bootinfo.rms_default_outlet = _default_outlet()


def _default_outlet():
	"""The first active outlet this user may see, or None.

	Runs as the session user, so `get_all` applies the User Permission predicates that are
	the outlet tenancy boundary — a manager restricted to one restaurant defaults to
	theirs rather than to whichever sorts first across the site.
	"""
	if frappe.session.user == "Guest":
		return None

	try:
		names = frappe.get_all(
			"RMS Restaurant Outlet",
			filters={"is_active": 1},
			order_by="name asc",
			limit=1,
			pluck="name",
		)
	except Exception:
		# Boot must never be the thing that breaks a login. Before the first migrate the
		# table does not exist yet, and a site that cannot boot cannot be repaired through
		# the UI.
		return None

	return names[0] if names else None
