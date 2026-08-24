# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Guest ordering page — served at /table?t=<qr_token>.

Renders a shell only. The menu is fetched by the page from
``rms.api.guest.get_menu`` so that this route stays cacheable-shaped and there is exactly
one place (``rms.api.guest``) where token validation lives.
"""

import frappe

no_cache = 1


def get_context(context):
	context.no_cache = 1
	context.show_sidebar = False
	# The token is deliberately *not* passed into the template. The page reads it from
	# location.search instead, so a table's credential is never baked into rendered HTML
	# that a proxy, a "save page as", or a screenshot of view-source could carry away.
	return context
