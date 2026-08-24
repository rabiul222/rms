# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""User manual — served at /manual.

The page itself is generated; see rms/tests/browser/manual/README.md. This controller
exists only to decide who may read it.

**Staff only, deliberately.** A www route is public by default, and the manual is not just
prose: every action carries a screen recording of the real application. Those clips show the
menu and its prices, table numbers, and invoice numbers. That does not belong on an
unauthenticated URL a search engine can index. Everyone who needs the manual has a login —
it documents a system you sign in to use.

**This gates the page, not the clips.** The videos live under ``rms/public/`` and are served
from ``/assets/rms/manual/videos/`` as ordinary static files, which Frappe does not put
behind a session. Anyone who knows a clip's URL can still fetch it directly. Closing that
would mean serving them through a whitelisted endpoint instead of ``/assets``, which costs
the browser caching that makes the page usable. It is recorded here rather than fixed
because the recorder is meant to be pointed at a demo site (see
``rms/tests/browser/manual/README.md``) — if you ever film against real trade, that decision
needs revisiting.

To publish the manual openly instead, delete this file. The page renders identically without
it; ``manual.html`` is standalone and needs no context from here.
"""

import frappe

no_cache = 1


def get_context(context):
	if frappe.session.user == "Guest":
		frappe.local.flags.redirect_location = "/login?redirect-to=/manual"
		raise frappe.Redirect

	context.no_cache = 1
	context.show_sidebar = False
	return context
