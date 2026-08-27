# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Shared, idempotent test fixtures for the RMS suite.

Everything here is get-or-create so a test run can be repeated against a dirty site
without tripping over duplicates.
"""

import frappe

TEST_PREFIX = "_RMS Test"

KITCHEN_GROUP = f"{TEST_PREFIX} Kitchen"
BAR_GROUP = f"{TEST_PREFIX} Bar"

BURGER = f"{TEST_PREFIX} Burger"
BEER = f"{TEST_PREFIX} Beer"
CHEESE = f"{TEST_PREFIX} Extra Cheese"


def ensure_erpnext_baseline():
	"""Seed the master data ERPNext creates in its *setup wizard*, not at install.

	A fresh ``bench new-site`` + ``install-app erpnext`` has zero Item Groups, UOMs,
	Territories, Customer Groups, Modes of Payment and Warehouse Types — they only appear
	when a human completes the wizard. CI builds a site from scratch every run, so without
	this the suite could never have passed there, however green it looked locally.

	ERPNext's own installer is called rather than hand-rolling records, so this cannot
	drift from what a real site actually gets.
	"""
	# Unconditional, and before the early return: seeding the data the wizard would have
	# created without also recording that the wizard ran leaves the site half-set-up.
	mark_setup_complete()

	if frappe.db.count("Item Group") and frappe.db.count("Warehouse Type"):
		ensure_price_list()
		ensure_fiscal_year()
		return

	from erpnext.setup.setup_wizard.operations.install_fixtures import install

	install(frappe.db.get_value("Country", {}, "name") or "Bangladesh")
	ensure_price_list()
	ensure_fiscal_year()
	frappe.db.commit()


def mark_setup_complete():
	"""Record that the setup wizard has been done, as completing it would.

	Without this the Desk is unusable, and it fails in two different ways depending on how
	far you get — which is why this needs both halves:

	1. ``frappe.is_setup_complete()`` reads ``Installed Application.is_setup_complete`` for
	   *both* frappe and erpnext. Until both are set the router sends every desk route to
	   ``/app/setup-wizard``, so the POS page is never reached at all.
	2. The default home page is separately pinned to ``setup-wizard`` at install
	   (``frappe/utils/install.py``). Setting only the flags above leaves it pointing there
	   while the router now believes setup is done, so it rewrites ``setup-wizard`` to
	   ``app``, which redirects to ``/desk``, which loads the home page again — a redirect
	   loop that never fires a ``load`` event.

	Both are what ``frappe/desk/page/setup_wizard/setup_wizard.py`` does on completion;
	this is not a shortcut around the wizard so much as the subset of it that a site with
	fixture-seeded master data still needs.

	Invisible on a long-lived dev site, where a human finished the wizard months ago.
	"""
	for app in ("frappe", "erpnext"):
		name = frappe.db.get_value("Installed Application", {"app_name": app}, "name")
		if name:
			frappe.db.set_value("Installed Application", name, "is_setup_complete", 1)

	if frappe.db.get_default("desktop:home_page") != "workspace":
		frappe.db.set_default("desktop:home_page", "workspace")

	# bootinfo is cached per user, and it carries both of the values above. Without this
	# the next login is served a boot payload that still describes an unconfigured site.
	frappe.clear_cache()


def ensure_price_list():
	"""A selling Price List, which ERPNext also only creates in its setup wizard.

	Without one, every Sales Invoice fails on ``selling_price_list``,
	``price_list_currency`` and ``plc_conversion_rate`` at submit.
	"""
	existing = frappe.db.get_value("Price List", {"selling": 1, "enabled": 1}, "name")
	if existing:
		return existing

	doc = frappe.get_doc(
		{
			"doctype": "Price List",
			"price_list_name": "Standard Selling",
			"selling": 1,
			"enabled": 1,
			"currency": "BDT",
		}
	)
	doc.flags.ignore_permissions = True
	doc.insert()
	return doc.name


def ensure_fiscal_year():
	"""A Fiscal Year covering today, or nothing can be posted.

	ERPNext refuses any Sales Invoice whose posting date falls outside an active fiscal
	year, so on a fresh site every settlement fails with a message that says nothing about
	the real cause. Kept separate from the rest of the baseline because a long-lived site
	eventually needs a *new* year even though its other master data is fine.
	"""
	today = frappe.utils.getdate()
	covering = frappe.db.exists(
		"Fiscal Year", {"year_start_date": ("<=", today), "year_end_date": (">=", today)}
	)
	if covering:
		return covering

	start = today.replace(month=1, day=1)
	end = today.replace(month=12, day=31)
	name = str(today.year)

	if frappe.db.exists("Fiscal Year", name):
		name = f"{name}-{frappe.generate_hash(length=4)}"

	doc = frappe.get_doc(
		{
			"doctype": "Fiscal Year",
			"year": name,
			"year_start_date": start,
			"year_end_date": end,
		}
	)
	doc.flags.ignore_permissions = True
	doc.insert()
	return doc.name


def get_company():
	"""The site's Company, creating one if the site has none.

	See :func:`ensure_erpnext_baseline` for why this cannot assume a configured site.
	"""
	# Unconditional: it short-circuits cheaply, and a site that already has a Company can
	# still be missing a fiscal year covering today — which fails every settlement with a
	# message that names no cause.
	ensure_erpnext_baseline()

	company = frappe.db.get_value("Company", {}, "name", order_by="creation asc")
	if company:
		return company

	doc = frappe.get_doc(
		{
			"doctype": "Company",
			"company_name": f"{TEST_PREFIX} Company",
			"abbr": "RMST",
			"default_currency": "BDT",
			"country": frappe.db.get_value("Country", {}, "name") or "Bangladesh",
			"create_chart_of_accounts_based_on": "Standard Template",
			"chart_of_accounts": "Standard",
		}
	)
	doc.flags.ignore_permissions = True
	doc.insert()
	frappe.db.commit()
	return doc.name


def get_warehouse(company):
	"""A leaf Warehouse for the company, creating one if the chart of accounts made none."""
	warehouse = frappe.db.get_value(
		"Warehouse", {"company": company, "is_group": 0}, "name", order_by="creation asc"
	)
	if warehouse:
		return warehouse

	parent = frappe.db.get_value("Warehouse", {"company": company, "is_group": 1}, "name")
	doc = frappe.get_doc(
		{
			"doctype": "Warehouse",
			"warehouse_name": f"{TEST_PREFIX} Store",
			"company": company,
			"is_group": 0,
			"parent_warehouse": parent,
		}
	)
	doc.flags.ignore_permissions = True
	doc.insert()
	return doc.name


def ensure_item_group(name, parent="All Item Groups", is_group=0):
	"""An Item Group, optionally nested.

	``parent``/``is_group`` exist for the QR menu restriction, which whitelists a group and
	is expected to carry everything filed beneath it. ERPNext's Item Group is a nested set,
	so a parent has to be marked ``is_group`` before anything can hang off it — a leaf
	rejects children.
	"""
	if not frappe.db.exists("Item Group", name):
		frappe.get_doc(
			{
				"doctype": "Item Group",
				"item_group_name": name,
				"parent_item_group": parent,
				"is_group": is_group,
			}
		).insert(ignore_permissions=True)
	return name


def ensure_item(item_code, item_group, rate):
	if not frappe.db.exists("Item", item_code):
		frappe.get_doc(
			{
				"doctype": "Item",
				"item_code": item_code,
				"item_name": item_code,
				"item_group": item_group,
				"stock_uom": "Nos",
				"is_stock_item": 0,
				"is_sales_item": 1,
				"standard_rate": rate,
			}
		).insert(ignore_permissions=True)
	return item_code


def ensure_customer():
	name = f"{TEST_PREFIX} Walk-in"
	if not frappe.db.exists("Customer", name):
		frappe.get_doc(
			{
				"doctype": "Customer",
				"customer_name": name,
				"customer_type": "Individual",
				"customer_group": frappe.db.get_value("Customer Group", {"is_group": 0}, "name"),
				"territory": frappe.db.get_value("Territory", {"is_group": 0}, "name"),
			}
		).insert(ignore_permissions=True)
	return name


def ensure_mode_of_payment_account(mode, company):
	"""POS Profile refuses a payment mode with no default account for the company."""
	existing = frappe.db.get_value(
		"Mode of Payment Account", {"parent": mode, "company": company}, "default_account"
	)
	if existing:
		return existing

	account = frappe.db.get_value("Company", company, "default_cash_account") or frappe.db.get_value(
		"Account",
		{"company": company, "account_type": ("in", ("Cash", "Bank")), "is_group": 0},
		"name",
	)
	if not account:
		raise RuntimeError(f"No cash/bank Account on company {company}.")

	doc = frappe.get_doc("Mode of Payment", mode)
	doc.append("accounts", {"company": company, "default_account": account})
	doc.save(ignore_permissions=True)
	return account


def ensure_pos_profile(company, warehouse, customer):
	name = f"{TEST_PREFIX} POS Profile"
	if frappe.db.exists("POS Profile", name):
		return name

	profile = frappe.get_doc(
		{
			"doctype": "POS Profile",
			"name": name,
			"company": company,
			"warehouse": warehouse,
			"customer": customer,
			"currency": frappe.db.get_value("Company", company, "default_currency"),
		}
	)

	for mode in ("Cash", "Credit Card"):
		if not frappe.db.exists("Mode of Payment", mode):
			continue

		ensure_mode_of_payment_account(mode, company)
		profile.append("payments", {"mode_of_payment": mode, "default": mode == "Cash"})

	profile.flags.ignore_mandatory = True
	profile.insert(ignore_permissions=True)
	return name


def ensure_outlet(**overrides):
	"""Create the standard test outlet with kitchen + bar stations and two tables."""
	company = get_company()
	warehouse = get_warehouse(company)
	customer = ensure_customer()

	ensure_item_group(KITCHEN_GROUP)
	ensure_item_group(BAR_GROUP)
	ensure_item(BURGER, KITCHEN_GROUP, 200)
	ensure_item(BEER, BAR_GROUP, 150)
	ensure_item(CHEESE, KITCHEN_GROUP, 50)

	outlet_name = f"{TEST_PREFIX} Bistro"
	if not frappe.db.exists("RMS Restaurant Outlet", outlet_name):
		doc = frappe.get_doc(
			{
				"doctype": "RMS Restaurant Outlet",
				"outlet_name": outlet_name,
				"company": company,
				"warehouse": warehouse,
				"default_customer": customer,
				"pos_profile": ensure_pos_profile(company, warehouse, customer),
				"currency": frappe.db.get_value("Company", company, "default_currency"),
				"is_active": 1,
				"auto_submit_sales_invoice": 1,
				"qr_self_order_mode": "Menu + Ordering (Staff Approval)",
				"qr_limit_categories": 0,
				**overrides,
			}
		)
		doc.insert(ignore_permissions=True)

	ensure_floor_and_tables(outlet_name)
	ensure_stations(outlet_name)
	return outlet_name


def set_qr_config(outlet, mode="Menu + Ordering (Staff Approval)", item_groups=None):
	"""Pin an outlet's QR settings, which a get-or-create fixture cannot.

	``ensure_outlet`` only fills these on first creation, so on a dev site whose outlet
	predates the QR fields every test would silently run against whatever ``bench migrate``
	and the defaults patch happened to leave behind. Called from ``setUp`` so each test
	states the configuration it is testing rather than inheriting one.

	``item_groups`` of None means no restriction; a list turns ``qr_limit_categories`` on.
	Passing an empty list is refused by ``validate_qr_ordering``, which is deliberate.

	No ``frappe.clear_cache()`` afterwards: ``rms.api.guest`` reads the outlet through
	``get_cached_doc``, and ``Document.save()`` already drops that entry in
	``run_post_save_methods``. Adding one here would look like it was load-bearing.
	"""
	doc = frappe.get_doc("RMS Restaurant Outlet", outlet)
	doc.qr_self_order_mode = mode
	doc.qr_limit_categories = 1 if item_groups else 0
	doc.set("qr_item_groups", [])
	for group in item_groups or []:
		doc.append("qr_item_groups", {"item_group": group})
	doc.flags.ignore_permissions = True
	doc.save()
	return doc


def ensure_floor_and_tables(outlet):
	area_name = "Main Dining"
	area = f"{outlet} - {area_name}"
	if not frappe.db.exists("RMS Floor Area", area):
		frappe.get_doc(
			{
				"doctype": "RMS Floor Area",
				"area_name": area_name,
				"outlet": outlet,
				"is_active": 1,
			}
		).insert(ignore_permissions=True)

	# Far enough apart that the shapes do not overlap. Left unset both tables default to
	# 0,0 and stack, and the browser suite's `.rms-floor-table` click is then intercepted
	# by whichever renders on top — a 30s timeout on a step that tests something else.
	#
	# These are **pixels**, whatever the DocType description says: `rms_floor.bundle.jsx`
	# puts them straight into `style={{ left: pos.x, top: pos.y }}`. A four-seat table is
	# `topWidth(seats) + SEAT_MARGIN * 2` across, comfortably over 150px, so the gap has to
	# be in the hundreds — tens looks like separation and is not.
	for number, (pos_x, pos_y) in (("T1", (24, 24)), ("T2", (320, 24))):
		table = f"{outlet} - {number}"
		if not frappe.db.exists("RMS Dining Table", table):
			frappe.get_doc(
				{
					"doctype": "RMS Dining Table",
					"table_number": number,
					"floor_area": area,
					"seating_capacity": 4,
					"status": "Available",
					"is_active": 1,
					"pos_x": pos_x,
					"pos_y": pos_y,
				}
			).insert(ignore_permissions=True)

	return area


def ensure_stations(outlet):
	kitchen = f"{outlet} - Kitchen"
	if not frappe.db.exists("RMS KDS Station", kitchen):
		doc = frappe.get_doc(
			{
				"doctype": "RMS KDS Station",
				"station_name": "Kitchen",
				"outlet": outlet,
				"is_active": 1,
				"is_default": 1,
			}
		)
		doc.append("item_groups", {"item_group": KITCHEN_GROUP})
		doc.insert(ignore_permissions=True)

	bar = f"{outlet} - Bar"
	if not frappe.db.exists("RMS KDS Station", bar):
		doc = frappe.get_doc(
			{
				"doctype": "RMS KDS Station",
				"station_name": "Bar",
				"outlet": outlet,
				"is_active": 1,
				"is_default": 0,
			}
		)
		doc.append("item_groups", {"item_group": BAR_GROUP})
		doc.insert(ignore_permissions=True)

	return kitchen, bar


def open_test_shift(outlet, opening_float=1000):
	shift = frappe.get_doc(
		{
			"doctype": "RMS POS Shift Session",
			"outlet": outlet,
			"user": frappe.session.user,
			"opening_float_cash": opening_float,
		}
	)
	shift.insert(ignore_permissions=True)
	shift.submit()
	return shift


def close_open_shifts(outlet):
	"""Leave no open shift behind, so the next test's open guard is clean."""
	for name in frappe.get_all(
		"RMS POS Shift Session",
		filters={"outlet": outlet, "status": "Open", "docstatus": 1},
		pluck="name",
	):
		frappe.db.set_value("RMS POS Shift Session", name, "status", "Closed")


# ------------------------------------------------------- recipes and stock ---

RAW_GROUP = f"{TEST_PREFIX} Raw"
BEEF = f"{TEST_PREFIX} Beef Mince"
BUN = f"{TEST_PREFIX} Bun"

# Weight-based ingredients must use a UOM that permits fractions: `Nos` is flagged
# "Must be Whole Number" in ERPNext, and wastage almost always yields a fraction.
BEEF_UOM = "Gram"
BEEF_QTY = 100.0
BEEF_RATE = 1.0  # per gram

BUN_UOM = "Nos"
BUN_QTY = 2.0
BUN_RATE = 10.0


def ensure_raw_material(item_code, valuation_rate, uom="Nos"):
	"""A stocked, non-sellable ingredient with a deterministic valuation."""
	ensure_item_group(RAW_GROUP)

	if not frappe.db.exists("Item", item_code):
		frappe.get_doc(
			{
				"doctype": "Item",
				"item_code": item_code,
				"item_name": item_code,
				"item_group": RAW_GROUP,
				"stock_uom": uom,
				"is_stock_item": 1,
				"is_sales_item": 0,
				"is_purchase_item": 1,
				"valuation_rate": valuation_rate,
			}
		).insert(ignore_permissions=True)
	else:
		frappe.db.set_value("Item", item_code, "valuation_rate", valuation_rate)

	return item_code


def seed_stock(warehouse, rows, company):
	"""Receive stock so a Material Issue has something to consume.

	``rows`` is ``[(item_code, qty, rate), ...]``.
	"""
	entry = frappe.get_doc(
		{
			"doctype": "Stock Entry",
			"stock_entry_type": "Material Receipt",
			"purpose": "Material Receipt",
			"company": company,
		}
	)

	for item_code, qty, rate in rows:
		entry.append(
			"items",
			{"item_code": item_code, "qty": qty, "t_warehouse": warehouse, "basic_rate": rate},
		)

	entry.flags.ignore_permissions = True
	entry.insert()
	entry.submit()
	return entry


def ensure_burger_recipe():
	"""100 g mince at 10% wastage + 2 buns per burger.

	Cost per serving: 100 x 1.1 x 1.0 + 2 x 10 = 130.
	Burger sells at 200, so food cost is 65%.
	"""
	ensure_raw_material(BEEF, BEEF_RATE, uom=BEEF_UOM)
	ensure_raw_material(BUN, BUN_RATE, uom=BUN_UOM)

	# Rewrite the ingredient rows every time rather than get-or-create: a recipe left
	# over from an older fixture shape would otherwise silently drive the assertions.
	if frappe.db.exists("RMS Recipe", BURGER):
		recipe = frappe.get_doc("RMS Recipe", BURGER)
	else:
		recipe = frappe.new_doc("RMS Recipe")
		recipe.menu_item = BURGER

	recipe.is_active = 1
	recipe.set("ingredients", [])
	recipe.append(
		"ingredients",
		{
			"raw_material_item": BEEF,
			"qty": BEEF_QTY,
			"uom": BEEF_UOM,
			"wastage_percentage": 10,
		},
	)
	recipe.append(
		"ingredients",
		{"raw_material_item": BUN, "qty": BUN_QTY, "uom": BUN_UOM, "wastage_percentage": 0},
	)
	recipe.flags.ignore_permissions = True
	recipe.save()
	return recipe


def ensure_stocked_kitchen(outlet):
	"""Recipe in place and enough stock on hand for a few hundred burgers."""
	company = frappe.db.get_value("RMS Restaurant Outlet", outlet, "company")
	warehouse = frappe.db.get_value("RMS Restaurant Outlet", outlet, "warehouse")

	ensure_burger_recipe()
	seed_stock(
		warehouse,
		[(BEEF, 100000, BEEF_RATE), (BUN, 2000, BUN_RATE)],
		company,
	)
	return warehouse


LOYALTY_PROGRAM = f"{TEST_PREFIX} Loyalty"
LOYALTY_CUSTOMER = f"{TEST_PREFIX} Member"

#: One point per unit of currency spent, and one point is worth one unit back.
#: Chosen so assertions read as money rather than as arithmetic.
LOYALTY_COLLECTION_FACTOR = 1.0
LOYALTY_CONVERSION_FACTOR = 1.0


def ensure_loyalty_program(company):
	"""A single-tier program with an expense account, ready to redeem against."""
	expense = frappe.db.get_value(
		"Account",
		{"company": company, "root_type": "Expense", "is_group": 0},
		"name",
	)
	if not expense:
		raise RuntimeError(f"No expense Account on company {company}.")

	cost_center = frappe.db.get_value("Company", company, "cost_center")

	if frappe.db.exists("Loyalty Program", LOYALTY_PROGRAM):
		doc = frappe.get_doc("Loyalty Program", LOYALTY_PROGRAM)
	else:
		doc = frappe.new_doc("Loyalty Program")
		doc.loyalty_program_name = LOYALTY_PROGRAM

	doc.update(
		{
			"loyalty_program_type": "Single Tier Program",
			"company": company,
			"from_date": "2000-01-01",
			"to_date": None,
			"conversion_factor": LOYALTY_CONVERSION_FACTOR,
			"expense_account": expense,
			"cost_center": cost_center,
			"expiry_duration": 0,
		}
	)
	doc.set("collection_rules", [])
	doc.append(
		"collection_rules",
		{"tier_name": "Base", "min_spent": 0, "collection_factor": LOYALTY_COLLECTION_FACTOR},
	)
	doc.flags.ignore_permissions = True
	doc.save()
	return doc.name


def ensure_loyalty_customer(company):
	"""A customer enrolled in :func:`ensure_loyalty_program`."""
	program = ensure_loyalty_program(company)

	if not frappe.db.exists("Customer", LOYALTY_CUSTOMER):
		frappe.get_doc(
			{
				"doctype": "Customer",
				"customer_name": LOYALTY_CUSTOMER,
				"customer_type": "Individual",
				"customer_group": frappe.db.get_value("Customer Group", {"is_group": 0}, "name"),
				"territory": frappe.db.get_value("Territory", {"is_group": 0}, "name"),
			}
		).insert(ignore_permissions=True)

	frappe.db.set_value("Customer", LOYALTY_CUSTOMER, "loyalty_program", program)
	return LOYALTY_CUSTOMER


def grant_loyalty_points(customer, company, points, program=None):
	"""Put points on a card directly, so a redemption test needs no prior sale.

	Earning points is ERPNext's job and is covered separately; this exists so
	redemption tests start from a known balance instead of a second invoice.
	"""
	from frappe.utils import add_days, today

	entry = frappe.new_doc("Loyalty Point Entry")
	entry.update(
		{
			"loyalty_program": program or ensure_loyalty_program(company),
			"customer": customer,
			"loyalty_points": points,
			"purchase_amount": points,
			"expiry_date": add_days(today(), 365),
			"posting_date": today(),
			"company": company,
			# ERPNext models a manual award as an entry with no invoice behind it.
			"invoice_type": "Sales Invoice",
			"discretionary_reason": "RMS test fixture",
		}
	)
	entry.flags.ignore_permissions = True
	entry.insert()
	return entry
