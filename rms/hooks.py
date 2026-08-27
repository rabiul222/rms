app_name = "rms"
app_title = "Restaurant Management for ERPNext"
app_publisher = "MD. Rabiul Islam"
app_description = "Restaurant management for ERPNext: POS with offline-resilient billing, floor plan, kitchen display, recipe stock depletion and QR table ordering."
app_email = "rabiul737@gmail.com"
app_license = "mit"
#: Square mark shown on the Marketplace profile and in the Frappe app switcher.
#: Resolves to rms/public/images/logo.png in this repo — the file has to ship, or the
#: listing renders a broken image.
app_logo_url = "/assets/rms/images/logo.png"

#: Single source of truth is rms/__init__.py; re-exported so Frappe and the Marketplace
#: read the same number the release tag was cut from.
from . import __version__ as app_version

# Apps
# ------------------

#: Frappe + ERPNext only. RMS never depends on `hrms` or the standalone `crm` app —
#: anything those provide (attendance, payroll, leave, sales pipeline) is out of scope
#: here, and a site that wants it installs the app alongside. Keeping the dependency
#: surface at two apps is what lets RMS install on a stock ERPNext bench.
required_apps = ["frappe/erpnext"]

# Each item in the list will be shown as an app in the apps page
# add_to_apps_screen = [
# 	{
# 		"name": "rms",
# 		"logo": "/assets/rms/logo.png",
# 		"title": "RMS",
# 		"route": "/rms",
# 		"has_permission": "rms.api.permission.has_app_permission"
# 	}
# ]

# Includes in <head>
# ------------------

# include js, css files in header of desk.html
#: `rms_tailwind.css` is compiled ahead of time from tailwind.src.css and committed —
#: never a CDN, and never the browser-side JIT. A POS on a restaurant LAN has to keep
#: rendering when the uplink drops, and a stylesheet that fails mid-service takes every
#: price on the screen with it. Tailwind's preflight is disabled in the config so it
#: styles our pages without resetting the Desk around them.
#:
#: Named as a bundle for the same reason as the JS below: the two stylesheets used to be
#: listed here as bare `/assets/rms/css/*.css` paths, which are served with a 12-hour
#: `Cache-Control` and no version in the URL, so a browser that had already opened the
#: POS ignored every rebuild for half a day. rms.bundle.css imports both, in order.
app_include_css = [
	"rms.bundle.css",
]

#: React screens, bundled by Frappe's own esbuild from the matching *.bundle.jsx.
#: Referenced by bare bundle name, not by path: esbuild emits a content-hashed
#: filename (rms_floor.bundle.<hash>.js) and Frappe resolves the real one through
#: assets.json. A hard-coded path 404s on the first rebuild that changes the hash,
#: and the *source* extension is what assets.json is keyed on — ".js" here misses.
#:
#: Both pages fall back to their legacy renderer when the bundle is absent, which is
#: deliberate (a till must not go blank) and is also why a wrong name here does not
#: announce itself: the screen renders, one design behind. The browser suite asserts
#: the React root exists for exactly that reason.
#: The last entry is plain JS, not a React screen, so its assets.json key ends ".js" —
#: same rule as above (the *source* extension), different answer. It is here rather than
#: alongside the reports because report ".js" files load per-report and cannot share code
#: any other way.
app_include_js = [
	"rms_floor.bundle.jsx",
	"rms_pos.bundle.jsx",
	"rms_orders.bundle.jsx",
	"rms_kds.bundle.jsx",
	"rms_report_filters.bundle.js",
]

#: Puts the user's default outlet in `frappe.boot`, so a report filter's `default` — which
#: is read synchronously — has a value without a round-trip. See rms/boot.py for why the
#: obvious alternative (resolving it in the report's onload) is a race.
extend_bootinfo = "rms.boot.boot_session"

# include js, css files in header of web template
# web_include_css = "/assets/rms/css/rms.css"
# web_include_js = "/assets/rms/js/rms.js"

# include custom scss in every website theme (without file extension ".scss")
# website_theme_scss = "rms/public/scss/website"

# include js, css files in header of web form
# webform_include_js = {"doctype": "public/js/doctype.js"}
# webform_include_css = {"doctype": "public/css/doctype.css"}

# include js in page
# page_js = {"page" : "public/js/file.js"}

# include js in doctype views
# doctype_js = {"doctype" : "public/js/doctype.js"}
# doctype_list_js = {"doctype" : "public/js/doctype_list.js"}
# doctype_tree_js = {"doctype" : "public/js/doctype_tree.js"}
# doctype_calendar_js = {"doctype" : "public/js/doctype_calendar.js"}

# Svg Icons
# ------------------
# include app icons in desk
# app_include_icons = "rms/public/icons.svg"

# Home Pages
# ----------

# application home page (will override Website Settings)
# home_page = "login"

# website user home page (by Role)
# role_home_page = {
# 	"Role": "home_page"
# }

# Generators
# ----------

# automatically create page for each record of this doctype
# website_generators = ["Web Page"]

# automatically load and sync documents of this doctype from downstream apps
# importable_doctypes = [doctype_1]

# Jinja
# ----------

# add methods and filters to jinja environment
# jinja = {
# 	"methods": "rms.utils.jinja_methods",
# 	"filters": "rms.utils.jinja_filters"
# }

# Installation
# ------------

# before_install = "rms.install.before_install"
after_install = "rms.setup.install.after_install"

# Uninstallation
# ------------

# before_uninstall = "rms.uninstall.before_uninstall"
# after_uninstall = "rms.uninstall.after_uninstall"

# Integration Setup
# ------------------
# To set up dependencies/integrations with other apps
# Name of the app being installed is passed as an argument

# before_app_install = "rms.utils.before_app_install"
# after_app_install = "rms.utils.after_app_install"

# Integration Cleanup
# -------------------
# To clean up dependencies/integrations with other apps
# Name of the app being uninstalled is passed as an argument

# before_app_uninstall = "rms.utils.before_app_uninstall"
# after_app_uninstall = "rms.utils.after_app_uninstall"

# Build
# ------------------
# To hook into the build process

# after_build = "rms.build.after_build"

# Desk Notifications
# ------------------
# See frappe.core.notifications.get_notification_config

# notification_config = "rms.notifications.get_notification_config"

# Permissions
# -----------
# Permissions evaluated in scripted ways

# permission_query_conditions = {
# 	"Event": "frappe.desk.doctype.event.event.get_permission_query_conditions",
# }
#
# has_permission = {
# 	"Event": "frappe.desk.doctype.event.event.has_permission",
# }

# Document Events
# ---------------
# Hook on document methods and events

doc_events = {
	"Sales Invoice": {
		# Selling a menu item consumes its recipe's raw materials, not the item itself.
		# Guarded internally by a savepoint so a stock failure never rolls back a sale.
		"on_submit": "rms.controllers.stock_controller.deplete_recipe_stock",
		# Runs before the link check, so voiding a settled order is possible at all.
		"before_cancel": "rms.controllers.sales_invoice.unlink_rms_order",
		"on_cancel": "rms.controllers.stock_controller.reverse_recipe_stock",
	}
}

# Scheduled Tasks
# ---------------

scheduler_events = {
	"hourly": [
		# EC-07: release tables whose guests never turned up, so the floor plan and
		# the availability engine stop holding seats for no-shows.
		"rms.rms.doctype.rms_reservation.rms_reservation.release_no_shows",
	],
	"daily": [
		# FR-09-001: draft Material Requests for ingredients running out of cover.
		"rms.api.procurement.auto_create_reorder_requests",
	],
}

# Testing
# -------

# before_tests = "rms.install.before_tests"

# Extend DocType Class
# ------------------------------
#
# Specify custom mixins to extend the standard doctype controller.
# extend_doctype_class = {
# 	"Task": "rms.custom.task.CustomTaskMixin"
# }

# Overriding Methods
# ------------------------------
#
# override_whitelisted_methods = {
# 	"frappe.desk.doctype.event.event.get_events": "rms.event.get_events"
# }
#
# each overriding function accepts a `data` argument;
# generated from the base implementation of the doctype dashboard,
# along with any modifications made in other Frappe apps
# override_doctype_dashboards = {
# 	"Task": "rms.task.get_dashboard_data"
# }

# exempt linked doctypes from being automatically cancelled
#
# auto_cancel_exempted_doctypes = ["Auto Repeat"]

# Ignore links to specified DocTypes when deleting documents
# -----------------------------------------------------------

# ignore_links_on_delete = ["Communication", "ToDo"]

# Request Events
# ----------------
# before_request = ["rms.utils.before_request"]
# after_request = ["rms.utils.after_request"]

# Job Events
# ----------
# before_job = ["rms.utils.before_job"]
# after_job = ["rms.utils.after_job"]

# User Data Protection
# --------------------

# user_data_fields = [
# 	{
# 		"doctype": "{doctype_1}",
# 		"filter_by": "{filter_by}",
# 		"redact_fields": ["{field_1}", "{field_2}"],
# 		"partial": 1,
# 	},
# 	{
# 		"doctype": "{doctype_2}",
# 		"filter_by": "{filter_by}",
# 		"partial": 1,
# 	},
# 	{
# 		"doctype": "{doctype_3}",
# 		"strict": False,
# 	},
# 	{
# 		"doctype": "{doctype_4}"
# 	}
# ]

# Authentication and authorization
# --------------------------------

# auth_hooks = [
# 	"rms.auth.validate"
# ]

# Automatically update python controller files with type annotations for this app.
# export_python_type_annotations = True

# default_log_clearing_doctypes = {
# 	"Logging DocType Name": 30  # days to retain logs
# }

# Translation
# ------------
# List of apps whose translatable strings should be excluded from this app's translations.
# ignore_translatable_strings_from = []
