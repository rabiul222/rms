# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Seed a demo restaurant you can actually drive: two outlets, a photographed menu,
costed recipes, stocked warehouses, staff, and a fortnight of trading history.

	bench --site <site> execute rms.setup.demo_data.seed

Idempotent. Every step is an ``ensure_*`` keyed on a stable name, so re-running fills gaps
rather than duplicating. The two exceptions are stock receipts and trading history, which
are guarded by a marker rather than by identity — see :func:`_already_traded`.

Distinct from the two seeders that already exist, and deliberately so:

- `rms.tests.fixtures` builds the smallest correct restaurant an assertion can run against
  (one burger, one beer, two tables). It is shaped for determinism, not for looking at.
- `rms.tests.seed_demo` puts a site into the exact state the browser suite asserts on.
- This module is for a **human** opening the POS, the floor plan, the KDS and the reports
  and wanting them to look like a working restaurant.

The ERPNext baseline helpers are imported from `rms.tests.fixtures` on purpose. What a
Frappe site needs before RMS can post anything — completed setup wizard, a selling price
list, a fiscal year covering today — is fiddly, was learned the hard way, and is documented
there. A second copy here would drift, and the failure mode of drift is a demo site that
looks seeded and then throws at settlement.

Images come from `rms/setup/demo_images.py`, which must have run first; anything it did not
fetch simply leaves `Item.image` empty and the POS falls back to initials.
"""

import os
import random

import frappe
from frappe.utils import add_days, add_to_date, cint, flt, get_datetime, getdate, now_datetime

from rms.setup.demo_menu import (
	ITEM_GROUPS,
	MENU,
	RAW_GROUP,
	RAW_MATERIALS,
	STATIONS,
	raw_material_uoms,
)
from rms.tests.fixtures import ensure_erpnext_baseline, mark_setup_complete

#: Fixed so a re-seed produces the same restaurant. A demo whose numbers move every run is
#: impossible to write a bug report against.
SEED = 20260806

#: Where `demo_images.py` stages its downloads, relative to the site's public files.
IMAGE_DIR = "rms_demo"

#: Thumbnails are square in the POS grid and round in the item card, so anything not
#: centre-cropped to 1:1 loses its subject to the crop.
IMAGE_SIZE = 600

PRICE_LIST = "Standard Selling"

# --------------------------------------------------------------------- outlets ---

#: (outlet_name, warehouse_name, service_charge_pct, [(area, rows, cols, capacity), ...])
#:
#: Two outlets rather than one because the outlet is the tenancy boundary: a single-outlet
#: site cannot show that the floor plan, the KDS and the reports actually filter by it, and
#: the outlet picker in the floor-plan toolbar has nothing to pick.
OUTLETS = [
	{
		"name": "Shadhona Dhanmondi",
		"warehouse": "Dhanmondi Kitchen",
		"service_charge": 10.0,
		"areas": [
			("Ground Floor", 4, 4, 4),
			("Mezzanine", 2, 4, 2),
			("Terrace", 2, 3, 6),
		],
	},
	{
		"name": "Shadhona Gulshan",
		"warehouse": "Gulshan Kitchen",
		"service_charge": 10.0,
		"areas": [
			("Main Hall", 3, 4, 4),
			("Private Dining", 1, 3, 8),
		],
	},
]

#: Mode of Payment name -> ERPNext type. bKash and Nagad are the two mobile wallets a Dhaka
#: restaurant actually takes; without them the tender list is unrecognisably foreign.
PAYMENT_MODES = [
	("Cash", "Cash"),
	("Credit Card", "Bank"),
	("bKash", "Phone"),
	("Nagad", "Phone"),
]

#: (first_last, email_local, staff_role, rms_role, hourly_rate)
STAFF = [
	("Rafiq Hasan", "rafiq", "Manager", "RMS Manager", 260),
	("Nusrat Jahan", "nusrat", "Cashier", "RMS Cashier", 190),
	("Imran Kabir", "imran", "Cashier", "RMS Cashier", 190),
	("Shirin Akter", "shirin", "Server", "RMS Waiter", 150),
	("Tanvir Ahmed", "tanvir", "Server", "RMS Waiter", 150),
	("Mitu Rahman", "mitu", "Server", "RMS Waiter", 150),
	("Jamal Uddin", "jamal", "Chef", "RMS Kitchen Staff", 300),
	("Sabbir Hossain", "sabbir", "Kitchen", "RMS Kitchen Staff", 170),
	("Farhana Islam", "farhana", "Host", "RMS Waiter", 160),
]

#: Regulars, so the customer picker and the loyalty screen are not empty. The last four are
#: enrolled in the loyalty programme.
CUSTOMERS = [
	("Ayesha Siddiqua", "01711000101"),
	("Kamrul Hasan", "01711000102"),
	("Sadia Afrin", "01711000103"),
	("Rezaul Karim", "01711000104"),
	("Tasnim Rahman", "01711000105"),
	("Mahbub Alam", "01711000106"),
	("Nadia Chowdhury", "01711000107"),
	("Shafiq Islam", "01711000108"),
	("Rumana Parvin", "01711000109"),
	("Arif Mahmud", "01711000110"),
	("Sharmin Sultana", "01711000111"),
	("Zahid Hasan", "01711000112"),
]

LOYALTY_PROGRAM = "Shadhona Rewards"
LOYALTY_MEMBERS = CUSTOMERS[-4:]

WALK_IN = "Walk-in Guest"

#: How much trading history to post. Fourteen days is enough for the day/week comparisons in
#: the reports to have something to compare, without making a re-seed take minutes.
HISTORY_DAYS = 14


# ===================================================================== entry ===


def seed(with_history=1, with_images=1):
	"""Build the whole demo site. Safe to re-run.

	`with_history=0` skips the fortnight of settled orders — much faster, and enough if you
	only want screens to render. `with_images=0` skips attaching photos.
	"""
	random.seed(SEED)
	with_history = int(with_history)
	with_images = int(with_images)

	print("baseline ...")
	ensure_erpnext_baseline()
	mark_setup_complete()
	company = _company()

	# Committed phase by phase rather than once at the end. These steps take minutes and any
	# one of them can hit a site-specific gap in ERPNext master data; a single trailing
	# commit throws away every earlier phase when that happens, so each fix costs a full
	# re-run instead of resuming.
	print("catalogue ...")
	_ensure_item_groups()
	_ensure_raw_materials()
	_ensure_menu_items(company)
	if with_images:
		_attach_images()
	_ensure_recipes()
	frappe.db.commit()  # nosemgrep - seeder/maintenance script, not a request cycle

	print("customers and staff ...")
	_ensure_customers(company)
	users = _ensure_staff_users()
	employees = _ensure_employees(company)
	frappe.db.commit()  # nosemgrep - seeder/maintenance script, not a request cycle

	print("payment modes ...")
	for mode, mode_type in PAYMENT_MODES:
		_ensure_mode_of_payment(mode, mode_type, company)
	frappe.db.commit()  # nosemgrep - seeder/maintenance script, not a request cycle

	outlets = []
	for spec in OUTLETS:
		print(f"outlet {spec['name']} ...")
		outlet = _ensure_outlet(spec, company)
		_ensure_floor(outlet, spec)
		_ensure_stations(outlet)
		_receive_stock(outlet, company)
		outlets.append(outlet)
		frappe.db.commit()  # nosemgrep - seeder/maintenance script, not a request cycle

	primary = outlets[0]
	if with_history:
		print(f"trading history ({HISTORY_DAYS} days) ...")
		_seed_history(primary, company, users)

	# Printers are created *after* the backfill, on purpose. `fire_kitchen_tickets` calls
	# `queue_ticket_print` for every ticket whose station has a printer, so seeding printers
	# first makes a fortnight of backdated orders enqueue a chit each — several hundred jobs
	# that no worker is draining, which trips Frappe's `QueueOverloaded` guard at 600 and
	# kills the run mid-history. A chit for an order that happened two weeks ago is also
	# meaningless. Live service, seeded below, does print — which is the part worth testing.
	print("printers ...")
	for outlet in outlets:
		_ensure_printers(outlet)
	frappe.db.commit()  # nosemgrep - seeder/maintenance script, not a request cycle

	print("live service ...")
	pos_shift = _seed_live_service(primary, company, users)
	_seed_staff_shifts(primary, company, employees, pos_shift)
	_seed_reservations(primary, company)
	_seed_waitlist(primary)

	frappe.db.commit()  # nosemgrep - seeder/maintenance script, not a request cycle
	_report(outlets)
	return outlets


# ================================================================= catalogue ===


def _company():
	company = frappe.db.get_value("Company", {}, "name", order_by="creation asc")
	if not company:
		# nosemgrep - developer-facing seeder message, never shown to a guest
		frappe.throw("No Company on this site — create one before seeding demo data.")
	return company


def _ensure_item_groups():
	for group in [*ITEM_GROUPS, RAW_GROUP]:
		if not frappe.db.exists("Item Group", group):
			frappe.get_doc(
				{
					"doctype": "Item Group",
					"item_group_name": group,
					"parent_item_group": "All Item Groups",
					"is_group": 0,
				}
			).insert(ignore_permissions=True)


def _ensure_raw_materials():
	for code, name, uom, rate in RAW_MATERIALS:
		if frappe.db.exists("Item", code):
			# Valuation drives every recipe cost and therefore every food-cost report, so it
			# is rewritten rather than left at whatever an older seed put there.
			frappe.db.set_value("Item", code, "valuation_rate", rate)
			continue

		frappe.get_doc(
			{
				"doctype": "Item",
				"item_code": code,
				"item_name": name,
				"item_group": RAW_GROUP,
				"stock_uom": uom,
				"is_stock_item": 1,
				"is_sales_item": 0,
				"is_purchase_item": 1,
				"valuation_rate": rate,
			}
		).insert(ignore_permissions=True)


def _ensure_menu_items(company):
	for row in MENU:
		if frappe.db.exists("Item", row["code"]):
			# Kept in step with the price list below. `get_menu_items` falls back to
			# `standard_rate` whenever an item has no Item Price row, so leaving a stale one
			# behind means a re-costed menu still shows its old price on any item whose
			# price row went missing.
			frappe.db.set_value("Item", row["code"], "standard_rate", row["rate"])
		else:
			frappe.get_doc(
				{
					"doctype": "Item",
					"item_code": row["code"],
					"item_name": row["name"],
					"item_group": row["group"],
					"stock_uom": "Nos",
					# A plated dish is not stock: it is assembled at the moment of sale, and
					# depletion happens against its recipe's ingredients instead. Leaving
					# these as stock items would make every sale fail on negative stock.
					"is_stock_item": 0,
					"is_sales_item": 1,
					"is_purchase_item": 0,
					"standard_rate": row["rate"],
					"description": row["name"],
				}
			).insert(ignore_permissions=True)

		_ensure_item_price(row["code"], row["rate"], company)


def _ensure_item_price(item_code, rate, company):
	"""A selling Item Price, because `standard_rate` is only the fallback.

	`get_menu_items` prefers the price list and falls back to `standard_rate`; the Sales
	Invoice always prices from the list. Seeding only `standard_rate` therefore shows one
	price on the POS tile and posts another on the invoice.
	"""
	price_list = frappe.db.get_value("Price List", PRICE_LIST, "name") or frappe.db.get_value(
		"Price List", {"selling": 1, "enabled": 1}, "name"
	)
	existing = frappe.db.get_value("Item Price", {"item_code": item_code, "price_list": price_list}, "name")
	if existing:
		frappe.db.set_value("Item Price", existing, "price_list_rate", rate)
		return

	frappe.get_doc(
		{
			"doctype": "Item Price",
			"item_code": item_code,
			"price_list": price_list,
			"price_list_rate": rate,
			"selling": 1,
			"currency": frappe.db.get_value("Company", company, "default_currency"),
		}
	).insert(ignore_permissions=True)


def _attach_images():
	"""Attach each staged photo to its Item, centre-cropped square.

	Cropping happens here rather than in the fetcher because Pillow lives in the bench
	virtualenv and the fetcher runs on the host, outside it.
	"""
	from io import BytesIO

	from PIL import Image

	staged = frappe.get_site_path("public", "files", IMAGE_DIR)
	if not os.path.isdir(staged):
		print(f"  no staged images at {staged} — run `python3 -m rms.setup.demo_images` first")
		return

	attached = 0
	for row in MENU:
		source = os.path.join(staged, f"{row['code'].lower()}.jpg")
		if not os.path.exists(source):
			continue

		file_name = f"{row['code'].lower()}.jpg"
		existing = frappe.db.get_value(
			"File",
			{"attached_to_doctype": "Item", "attached_to_name": row["code"], "file_name": file_name},
			"file_url",
		)
		if existing:
			frappe.db.set_value("Item", row["code"], "image", existing)
			continue

		image = Image.open(source).convert("RGB")
		width, height = image.size
		side = min(width, height)
		image = image.crop(
			(
				(width - side) // 2,
				(height - side) // 2,
				(width + side) // 2,
				(height + side) // 2,
			)
		).resize((IMAGE_SIZE, IMAGE_SIZE), Image.LANCZOS)

		buffer = BytesIO()
		image.save(buffer, "JPEG", quality=82, optimize=True)

		doc = frappe.get_doc(
			{
				"doctype": "File",
				"file_name": file_name,
				"attached_to_doctype": "Item",
				"attached_to_name": row["code"],
				"attached_to_field": "image",
				"content": buffer.getvalue(),
				"is_private": 0,
			}
		)
		doc.flags.ignore_permissions = True
		doc.insert()
		frappe.db.set_value("Item", row["code"], "image", doc.file_url)
		attached += 1

	print(f"  attached {attached} images")


def _ensure_recipes():
	uoms = raw_material_uoms()

	for row in MENU:
		if frappe.db.exists("RMS Recipe", row["code"]):
			recipe = frappe.get_doc("RMS Recipe", row["code"])
		else:
			recipe = frappe.new_doc("RMS Recipe")
			recipe.menu_item = row["code"]

		recipe.is_active = 1
		recipe.serving_uom = "Nos"
		recipe.selling_rate = row["rate"]
		# Rewritten rather than appended to: a recipe left over from an earlier shape would
		# otherwise quietly drive every food-cost number on the site.
		recipe.set("ingredients", [])
		for raw_code, qty, wastage in row["recipe"]:
			recipe.append(
				"ingredients",
				{
					"raw_material_item": raw_code,
					"qty": qty,
					"uom": uoms[raw_code],
					"wastage_percentage": wastage,
				},
			)

		recipe.flags.ignore_permissions = True
		recipe.save()


# ========================================================= people and tenders ===


def _ensure_customers(company):
	group = frappe.db.get_value("Customer Group", {"is_group": 0}, "name")
	territory = frappe.db.get_value("Territory", {"is_group": 0}, "name")

	for name in [WALK_IN, *(c[0] for c in CUSTOMERS)]:
		if frappe.db.exists("Customer", name):
			continue
		frappe.get_doc(
			{
				"doctype": "Customer",
				"customer_name": name,
				"customer_type": "Individual",
				"customer_group": group,
				"territory": territory,
			}
		).insert(ignore_permissions=True)

	for name, mobile in CUSTOMERS:
		frappe.db.set_value("Customer", name, "mobile_no", mobile)

	program = _ensure_loyalty_program(company)
	for name, _mobile in LOYALTY_MEMBERS:
		frappe.db.set_value("Customer", name, "loyalty_program", program)


def _ensure_loyalty_program(company):
	expense = frappe.db.get_value(
		"Account", {"company": company, "root_type": "Expense", "is_group": 0}, "name"
	)
	if not expense:
		frappe.throw(f"No expense Account on company {company}.")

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
			"conversion_factor": 1.0,
			"expense_account": expense,
			"cost_center": frappe.db.get_value("Company", company, "cost_center"),
			"expiry_duration": 0,
		}
	)
	doc.set("collection_rules", [])
	# One point per 20 BDT spent, redeemable at 1 BDT — a ~5% return, which is what these
	# programmes actually run at. A 1:1 factor makes points read as a second currency.
	doc.append("collection_rules", {"tier_name": "Base", "min_spent": 0, "collection_factor": 0.05})
	doc.flags.ignore_permissions = True
	doc.save()
	return doc.name


def _ensure_staff_users():
	"""Desk users for the staff, so `server` on an order names a person, not Administrator."""
	users = []
	for full_name, local, _staff_role, rms_role, _rate in STAFF:
		email = f"{local}@shadhona.test"
		first, last = full_name.split(" ", 1)

		if not frappe.db.exists("User", email):
			doc = frappe.get_doc(
				{
					"doctype": "User",
					"email": email,
					"first_name": first,
					"last_name": last,
					"send_welcome_email": 0,
					"user_type": "System User",
				}
			)
			doc.flags.ignore_permissions = True
			doc.insert()
		else:
			doc = frappe.get_doc("User", email)

		for role in (rms_role, "Employee"):
			if role and frappe.db.exists("Role", role) and role not in [r.role for r in doc.roles]:
				doc.append("roles", {"role": role})
		doc.flags.ignore_permissions = True
		doc.save()

		users.append(email)
	return users


def _ensure_employees(company):
	"""ERPNext Employees for the staff, so labour cost has a payroll source.

	`RMS Staff Shift.set_hourly_rate` falls back to `Employee.ctc` when no rate is given, so
	without these the labour-cost column on every shift reads zero. This uses ERPNext core's
	Employee (module Setup, present without hrms) purely to read `ctc`; hrms stays out of scope.
	"""
	employees = {}
	joining = add_days(getdate(), -400)

	# Designation is a Link, so `ignore_mandatory` does not get past it — link validation
	# runs regardless. A site whose setup wizard was never completed has none of these.
	for designation in sorted({row[2] for row in STAFF}):
		if not frappe.db.exists("Designation", designation):
			frappe.get_doc({"doctype": "Designation", "designation_name": designation}).insert(
				ignore_permissions=True
			)

	for full_name, local, staff_role, _rms_role, rate in STAFF:
		email = f"{local}@shadhona.test"
		existing = frappe.db.get_value("Employee", {"user_id": email}, "name")
		if existing:
			employees[email] = existing
			continue

		doc = frappe.get_doc(
			{
				"doctype": "Employee",
				"employee_name": full_name,
				"first_name": full_name.split(" ", 1)[0],
				"company": company,
				"gender": "Female" if local in ("nusrat", "shirin", "mitu", "farhana") else "Male",
				"date_of_birth": add_days(getdate(), -365 * 28),
				"date_of_joining": joining,
				"status": "Active",
				"user_id": email,
				"designation": staff_role,
				# Annual, because that is what `ctc` means; the shift controller divides by a
				# 2080-hour year to get back to the hourly rate seeded alongside it.
				"ctc": rate * 2080,
			}
		)
		doc.flags.ignore_permissions = True
		doc.flags.ignore_mandatory = True
		doc.insert()
		employees[email] = doc.name

	return employees


def _ensure_mode_of_payment(mode, mode_type, company):
	"""A tender with a company account, or ERPNext rejects the invoice at submit.

	`get_modes_of_payment` filters on exactly this, so a mode with no account never even
	reaches the cashier — which is the desired behaviour, and also why seeding the Mode of
	Payment without its account would silently leave it off the POS.
	"""
	if not frappe.db.exists("Mode of Payment", mode):
		frappe.get_doc(
			{"doctype": "Mode of Payment", "mode_of_payment": mode, "type": mode_type, "enabled": 1}
		).insert(ignore_permissions=True)

	if frappe.db.get_value("Mode of Payment Account", {"parent": mode, "company": company}, "name"):
		return

	if mode_type == "Cash":
		account = frappe.db.get_value("Company", company, "default_cash_account")
	else:
		account = frappe.db.get_value("Company", company, "default_bank_account")

	account = account or frappe.db.get_value(
		"Account",
		{"company": company, "account_type": ("in", ("Cash", "Bank")), "is_group": 0},
		"name",
	)
	if not account:
		frappe.throw(f"No cash/bank Account on company {company}.")

	doc = frappe.get_doc("Mode of Payment", mode)
	doc.append("accounts", {"company": company, "default_account": account})
	doc.flags.ignore_permissions = True
	doc.save()


# =================================================================== outlets ===


def _ensure_warehouse(name, company):
	abbr = frappe.db.get_value("Company", company, "abbr")
	full = f"{name} - {abbr}"
	if frappe.db.exists("Warehouse", full):
		return full

	parent = frappe.db.get_value("Warehouse", {"company": company, "is_group": 1}, "name")

	# With perpetual inventory on, every Stock Entry needs an account for its warehouse, and
	# a warehouse created through the API does not reliably get one. ERPNext accepts several
	# warehouses sharing the company's default inventory account, which is what a site that
	# never built per-warehouse accounts already does.
	account = frappe.db.get_value("Company", company, "default_inventory_account") or frappe.db.get_value(
		"Account", {"company": company, "account_type": "Stock", "is_group": 0}, "name"
	)

	doc = frappe.get_doc(
		{
			"doctype": "Warehouse",
			"warehouse_name": name,
			"company": company,
			"is_group": 0,
			"parent_warehouse": parent,
			"account": account,
		}
	)
	doc.flags.ignore_permissions = True
	doc.insert()

	# `erpnext.stock.get_warehouse_account_map` memoises into `frappe.flags` for the life of
	# the process and is only rebuilt when the flag is empty. The first outlet's Material
	# Receipt populates it, so the *second* outlet's warehouse — created after that — is
	# absent from the map and its Stock Entry fails with "not linked to any account", while
	# the warehouse record plainly has one. Only bites a process that creates a warehouse
	# after posting stock, which is exactly what seeding two outlets in a loop does.
	#
	# Popped, not set to None: the rebuild path starts with `frappe.flags.setdefault(...)`,
	# and `setdefault` keeps an existing None instead of replacing it, so nulling the flag
	# turns the stale-cache error into an AttributeError one frame deeper.
	frappe.flags.pop("warehouse_account_map", None)

	return doc.name


def _ensure_pos_profile(outlet_name, company, warehouse):
	name = f"{outlet_name} POS"
	if frappe.db.exists("POS Profile", name):
		return name

	profile = frappe.get_doc(
		{
			"doctype": "POS Profile",
			"name": name,
			"company": company,
			"warehouse": warehouse,
			"customer": WALK_IN,
			"currency": frappe.db.get_value("Company", company, "default_currency"),
			"selling_price_list": PRICE_LIST,
		}
	)
	for mode, _type in PAYMENT_MODES:
		profile.append("payments", {"mode_of_payment": mode, "default": mode == "Cash"})

	profile.flags.ignore_mandatory = True
	profile.flags.ignore_permissions = True
	profile.insert()
	return name


def _ensure_service_charge_account(company):
	"""An Income account for the 10% service charge.

	`create_sales_invoice_from_rms_order` appends the service charge as an `Actual` tax row
	whose `account_head` is this field. Leave it empty on an outlet that has
	`apply_service_charge` on and every settlement dies at invoice insert with a bare
	`MandatoryError: account_head` — which names neither the outlet nor the service charge.
	"""
	abbr = frappe.db.get_value("Company", company, "abbr")
	name = f"Service Charge - {abbr}"
	if frappe.db.exists("Account", name):
		return name

	parent = frappe.db.get_value(
		"Account",
		{"company": company, "root_type": "Income", "is_group": 1, "account_name": "Direct Income"},
		"name",
	) or frappe.db.get_value("Account", {"company": company, "root_type": "Income", "is_group": 1}, "name")

	doc = frappe.get_doc(
		{
			"doctype": "Account",
			"account_name": "Service Charge",
			"parent_account": parent,
			"company": company,
			"root_type": "Income",
			"report_type": "Profit and Loss",
			"is_group": 0,
		}
	)
	doc.flags.ignore_permissions = True
	doc.insert()
	return doc.name


def _ensure_outlet(spec, company):
	name = spec["name"]
	warehouse = _ensure_warehouse(spec["warehouse"], company)
	service_charge_account = _ensure_service_charge_account(company)
	cost_center = frappe.db.get_value("Company", company, "cost_center")

	if frappe.db.exists("RMS Restaurant Outlet", name):
		# Repaired rather than skipped. These two are the fields that make settlement work,
		# and an outlet seeded before they were set would otherwise stay broken through
		# every subsequent re-run — the failure only surfaces at the end of a sale.
		frappe.db.set_value(
			"RMS Restaurant Outlet",
			name,
			{"service_charge_account": service_charge_account, "cost_center": cost_center},
		)
		return name

	doc = frappe.get_doc(
		{
			"doctype": "RMS Restaurant Outlet",
			"outlet_name": name,
			"company": company,
			"warehouse": warehouse,
			"default_customer": WALK_IN,
			"pos_profile": _ensure_pos_profile(name, company, warehouse),
			"selling_price_list": PRICE_LIST,
			"default_mode_of_payment": "Cash",
			"currency": frappe.db.get_value("Company", company, "default_currency"),
			"is_active": 1,
			"apply_service_charge": 1,
			"service_charge_percentage": spec["service_charge"],
			"service_charge_account": service_charge_account,
			"cost_center": cost_center,
			"auto_submit_sales_invoice": 1,
			"deplete_stock_on_sale": 1,
		}
	)
	doc.flags.ignore_permissions = True
	doc.insert()
	return doc.name


def _ensure_floor(outlet, spec):
	"""Floor areas laid out on a grid, so the floor plan opens on something arranged.

	`pos_x`/`pos_y` are what the React floor plan positions tables by. Left at zero every
	table stacks on the origin, and the screen looks broken rather than empty.
	"""
	x_gap = 280
	y_gap = 170
	number = 1
	for order, (area_name, rows, cols, capacity) in enumerate(spec["areas"], start=1):
		area = f"{outlet} - {area_name}"
		if not frappe.db.exists("RMS Floor Area", area):
			frappe.get_doc(
				{
					"doctype": "RMS Floor Area",
					"area_name": area_name,
					"outlet": outlet,
					"display_order": order,
					"is_active": 1,
				}
			).insert(ignore_permissions=True)

		for r in range(rows):
			for c in range(cols):
				table_number = f"T{number:02d}"
				number += 1
				full = f"{outlet} - {table_number}"
				if frappe.db.exists("RMS Dining Table", full):
					# Older demo seeds used a 150px x-gap, but the rendered furniture footprint
					# for a six-seat rectangle is 232px before its neighbours' chairs. Repair
					# only blank/old demo coordinates so a hand-arranged real room stays put.
					current = frappe.db.get_value("RMS Dining Table", full, ["pos_x", "pos_y"], as_dict=True)
					old_x = 80 + c * 150
					old_y = 80 + r * 140
					new_x = 80 + c * x_gap
					new_y = 80 + r * y_gap
					if not current or (
						(cint(current.pos_x) == 0 and cint(current.pos_y) == 0)
						or (cint(current.pos_x) == old_x and cint(current.pos_y) == old_y)
					):
						frappe.db.set_value(
							"RMS Dining Table",
							full,
							{"pos_x": new_x, "pos_y": new_y},
							update_modified=False,
						)
					continue

				seats = capacity + (2 if (r + c) % 4 == 0 else 0)
				frappe.get_doc(
					{
						"doctype": "RMS Dining Table",
						"table_number": table_number,
						"floor_area": area,
						# Set explicitly even though `outlet` is `fetch_from: floor_area.outlet`.
						# Autoname is `format:{outlet} - {table_number}` and `set_new_name` runs
						# *before* the validate pass that resolves fetch_from, so relying on the
						# fetch names every table " - T01" and the get-or-create above never
						# matches — a re-seed would stack duplicates instead of skipping.
						"outlet": outlet,
						"seating_capacity": seats,
						"shape": "Round" if seats <= 4 else "Rectangle",
						"status": "Available",
						"is_active": 1,
						"pos_x": 80 + c * x_gap,
						"pos_y": 80 + r * y_gap,
					}
				).insert(ignore_permissions=True)


def _ensure_stations(outlet):
	for station_name, groups, is_default in STATIONS:
		full = f"{outlet} - {station_name}"
		if frappe.db.exists("RMS KDS Station", full):
			continue

		doc = frappe.get_doc(
			{
				"doctype": "RMS KDS Station",
				"station_name": station_name,
				"outlet": outlet,
				"is_active": 1,
				"is_default": 1 if is_default else 0,
			}
		)
		for group in groups:
			doc.append("item_groups", {"item_group": group})
		doc.flags.ignore_permissions = True
		doc.insert()


def _ensure_printers(outlet):
	"""One receipt printer plus a docket printer per station, all on the loopback.

	Pointed at 127.0.0.1 deliberately: the print queue must have somewhere to aim, and a
	real LAN address on a demo site produces connection timeouts that look like bugs.
	"""
	specs = [("Front Counter", "Receipt", None)]
	specs += [(f"{station} Docket", "Kitchen", f"{outlet} - {station}") for station, _g, _d in STATIONS]

	for printer_name, purpose, station in specs:
		full = f"{outlet} - {printer_name}"
		if frappe.db.exists("RMS Printer", full):
			continue

		frappe.get_doc(
			{
				"doctype": "RMS Printer",
				"printer_name": printer_name,
				"outlet": outlet,
				"purpose": purpose,
				"kds_station": station,
				"is_active": 1,
				"host": "127.0.0.1",
				"port": 9100,
				"timeout": 5,
				"chars_per_line": 48 if purpose == "Receipt" else 42,
				"has_cash_drawer": 1 if purpose == "Receipt" else 0,
				"drawer_pin": "2" if purpose == "Receipt" else None,
			}
		).insert(ignore_permissions=True)


def _receive_stock(outlet, company):
	"""One Material Receipt covering every ingredient, sized for the demo's throughput.

	Guarded on the warehouse already holding the pantry staple rather than on a document
	name, because a second receipt is harmless but slow, and re-running the seeder is
	something you do often.
	"""
	warehouse = frappe.db.get_value("RMS Restaurant Outlet", outlet, "warehouse")

	on_hand = frappe.db.get_value("Bin", {"item_code": "RM-ONION", "warehouse": warehouse}, "actual_qty")
	if flt(on_hand) > 5000:
		return

	entry = frappe.get_doc(
		{
			"doctype": "Stock Entry",
			"stock_entry_type": "Material Receipt",
			"purpose": "Material Receipt",
			"company": company,
		}
	)
	for code, _name, uom, rate in RAW_MATERIALS:
		# Grams and millilitres need bulk quantities to survive a fortnight of service;
		# whole units (eggs, cans, bottles) do not.
		qty = 400 if uom == "Nos" else 200_000
		entry.append(
			"items",
			{"item_code": code, "qty": qty, "t_warehouse": warehouse, "basic_rate": rate},
		)

	entry.flags.ignore_permissions = True
	entry.insert()
	entry.submit()


# =================================================================== trading ===


def _drain_job_queue():
	"""Discard pending background jobs.

	Frappe refuses to enqueue past 600 pending jobs (`QueueOverloaded`). On a dev site with
	no worker running nothing ever drains the queue, and bulk work here generates jobs in
	the hundreds — ERPNext enqueues a Repost Item Valuation for every stock document
	cancelled, and each fired kitchen ticket queues a chit. Both overrun the guard and abort
	the run partway through, leaving half a restaurant behind.

	Safe to discard here because every job in flight belongs to demo documents this module
	just created or is about to delete. It is emphatically not safe on a real site, which is
	why it lives in the demo seeder and not in a shared utility.
	"""
	from frappe.utils.doctor import purge_pending_jobs

	try:
		return purge_pending_jobs(site=frappe.local.site)
	except Exception as exc:  # a full queue must not be what stops a demo seed
		print(f"  could not drain job queue: {exc}")
		return 0


def _menu_pool():
	"""Menu rows grouped by course, for assembling plausible orders."""
	pool = {"Appetizer": [], "Main Course": [], "Dessert": [], "Beverage": []}
	for row in MENU:
		pool[row["course"]].append(row)
	return pool


def _compose_order_items(pool, guests):
	"""A basket that looks like a table of `guests` actually ordered it.

	Mains scale with the head count; starters, breads and desserts do not, because in a real
	bill they are shared. A uniform random basket makes every average per-cover figure in the
	reports wrong in the same direction.
	"""
	items = []

	for row in random.sample(pool["Main Course"], k=min(guests, len(pool["Main Course"]))):
		items.append((row, 1))

	if random.random() < 0.75:
		for row in random.sample(pool["Appetizer"], k=random.randint(1, 2)):
			items.append((row, random.randint(1, 2)))

	if random.random() < 0.85:
		items.append((random.choice(pool["Beverage"]), max(1, guests - random.randint(0, 1))))

	if random.random() < 0.35:
		items.append((random.choice(pool["Dessert"]), random.randint(1, 2)))

	return items


def _already_traded(outlet):
	return frappe.db.count("RMS Order", {"outlet": outlet, "docstatus": 1}) > 0


def _open_shift(outlet, company, user, opening_time, opening_float=5000):
	shift = frappe.get_doc(
		{
			"doctype": "RMS POS Shift Session",
			"outlet": outlet,
			"user": user,
			"company": company,
			"opening_float_cash": opening_float,
			"opening_time": opening_time,
		}
	)
	shift.flags.ignore_permissions = True
	shift.insert()
	shift.submit()
	return shift


def _post_order(outlet, company, shift, table, order_time, server, customer, guests, items, settle):
	"""Insert, submit and optionally settle one order at a chosen point in time.

	`order_time` is set before submit because the Sales Invoice takes its `posting_date`
	from it — that is the only lever that backdates the accounting, and without it a
	fortnight of history all lands on today and every trend report is a single spike.
	"""
	order = frappe.new_doc("RMS Order")
	order.update(
		{
			"outlet": outlet,
			"company": company,
			"order_type": "Dine-In" if table else random.choice(["Takeaway", "Counter"]),
			"order_source": "POS",
			"dining_table": table,
			"guest_count": guests,
			"shift_session": shift.name,
			"customer": customer,
			"server": server,
			"order_time": order_time,
		}
	)

	for row, qty in items:
		order.append(
			"items",
			{
				"item_code": row["code"],
				"qty": qty,
				"rate": row["rate"],
				"course": row["course"],
			},
		)

	order.flags.ignore_permissions = True
	order.insert()
	order.submit()

	if not settle:
		return order

	from rms.api.pos import settle_order

	mode = random.choices([m for m, _t in PAYMENT_MODES], weights=[45, 25, 22, 8], k=1)[0]
	tip = _tip(order.grand_total)

	# The tender has to cover the tip as well as the bill: `get_total_payable` adds the tip
	# to the grand total, and settlement rejects anything short of it. Tendering the grand
	# total alone fails on exactly the orders that happened to draw a tip.
	settle_order(
		order.name,
		[{"mode_of_payment": mode, "amount": flt(order.grand_total) + tip}],
		tip_amount=tip,
		_internal=True,
	)
	return order


def _tip(grand_total):
	if random.random() > 0.35:
		return 0
	return round(flt(grand_total) * random.choice([0.05, 0.08, 0.10]), 0)


def _seed_history(outlet, company, users):
	"""A fortnight of settled trade: busier at weekends, two services a day.

	Every one of these posts a real Sales Invoice and, because the outlet depletes stock, a
	real Material Issue against the recipes — which is the whole point. Faking the numbers
	into the tables directly would leave the food-cost reports reading zero.
	"""
	if _already_traded(outlet):
		print("  history already present, skipping")
		return

	pool = _menu_pool()
	tables = frappe.get_all("RMS Dining Table", filters={"outlet": outlet}, pluck="name")
	customers = [WALK_IN, WALK_IN, *(c[0] for c in CUSTOMERS)]
	cashiers = [u for u in users if u.startswith(("nusrat", "imran"))] or [frappe.session.user]
	servers = [u for u in users if u.startswith(("shirin", "tanvir", "mitu"))] or [frappe.session.user]

	posted = 0
	for day_offset in range(HISTORY_DAYS, 0, -1):
		day = add_days(getdate(), -day_offset)
		# Thursday and Friday are the Dhaka weekend; weekday() 3 and 4.
		busy = day.weekday() in (3, 4)

		for service, start_hour in (("lunch", 12), ("dinner", 19)):
			covers = random.randint(14, 22) if busy else random.randint(7, 13)
			if service == "lunch":
				covers = max(4, covers - 4)

			cashier = random.choice(cashiers)
			shift = _open_shift(
				outlet,
				company,
				cashier,
				get_datetime(f"{day} {start_hour:02d}:00:00"),
			)

			for _ in range(covers):
				guests = random.choices([1, 2, 3, 4, 6], weights=[10, 35, 20, 25, 10])[0]
				order_time = add_to_date(
					get_datetime(f"{day} {start_hour:02d}:00:00"),
					minutes=random.randint(0, 200),
				)
				_post_order(
					outlet,
					company,
					shift,
					random.choice(tables) if random.random() < 0.8 else None,
					order_time,
					random.choice(servers),
					random.choice(customers),
					guests,
					_compose_order_items(pool, guests),
					settle=True,
				)
				posted += 1

			_close_shift(shift, add_to_date(get_datetime(f"{day} {start_hour:02d}:00:00"), hours=5))
			frappe.db.commit()  # nosemgrep - seeder/maintenance script, not a request cycle

		_drain_job_queue()
		print(f"  {day} — {posted} orders so far")

	# Every historical order released its table to Dirty on settlement. Left that way the
	# floor plan opens on a restaurant that has not been bussed in two weeks.
	_reset_tables(outlet)


def _close_shift(shift, closing_time):
	"""Close a shift without going through `close_shift`.

	The API reconciles counted cash and posts a variance journal, which is right for a real
	close and wrong here: it would put fourteen days of nuisance variance entries into the
	ledger for no demonstrative gain.
	"""
	expected = flt(
		frappe.db.sql(
			"""select coalesce(sum(p.amount), 0)
			from `tabRMS Order Payment` p
			inner join `tabRMS Order` o on o.name = p.parent
			where o.shift_session = %s and p.mode_of_payment = 'Cash' and o.docstatus = 1""",
			shift.name,
		)[0][0]
	)
	totals = frappe.db.sql(
		"""select count(*), coalesce(sum(grand_total), 0)
		from `tabRMS Order` where shift_session = %s and docstatus = 1""",
		shift.name,
	)[0]

	frappe.db.set_value(
		"RMS POS Shift Session",
		shift.name,
		{
			"status": "Closed",
			"closing_time": closing_time,
			"expected_cash": flt(shift.opening_float_cash) + expected,
			"counted_cash": flt(shift.opening_float_cash) + expected,
			"cash_variance": 0,
			"total_orders": totals[0],
			"total_sales": flt(totals[1]),
		},
		update_modified=False,
	)


def _reset_tables(outlet):
	for name in frappe.get_all("RMS Dining Table", filters={"outlet": outlet}, pluck="name"):
		frappe.db.set_value(
			"RMS Dining Table",
			name,
			{
				"status": "Available",
				"current_active_order": None,
				"occupied_since": None,
				"current_server": None,
			},
			update_modified=False,
		)


def _seed_live_service(outlet, company, users):
	"""Mid-service state: an open shift, occupied tables, and a KDS board with tickets.

	This is what makes the floor plan and the KDS worth opening. Without it both screens are
	technically correct and completely empty.
	"""
	from rms.setup.demo import reset_transactions

	# Guarded on live orders rather than on a marker. `reset_transactions` frees the tables
	# and closes the shift, but it deliberately does not delete RMS Orders — they are
	# accounting records — so without this a re-seed leaves the previous run's unsettled
	# orders behind and posts seven more on top of them.
	live_orders = frappe.db.count(
		"RMS Order", {"outlet": outlet, "docstatus": 1, "status": ("in", ("In Progress", "Ready"))}
	)
	if live_orders:
		print(f"  {live_orders} orders already in service, skipping")
		return frappe.db.get_value(
			"RMS POS Shift Session", {"outlet": outlet, "status": "Open", "docstatus": 1}, "name"
		)

	reset_transactions(outlet)

	pool = _menu_pool()
	servers = [u for u in users if u.startswith(("shirin", "tanvir", "mitu"))] or [frappe.session.user]
	cashier = next((u for u in users if u.startswith("nusrat")), frappe.session.user)

	shift = _open_shift(outlet, company, cashier, add_to_date(now_datetime(), hours=-2))

	tables = frappe.get_all(
		"RMS Dining Table",
		filters={"outlet": outlet, "status": "Available"},
		pluck="name",
		order_by="name",
	)
	live = random.sample(tables, k=min(7, len(tables)))

	for offset, table in enumerate(live):
		guests = random.choice([2, 2, 3, 4, 4, 6])
		order = _post_order(
			outlet,
			company,
			shift,
			table,
			# Staggered so a freshly-seeded KDS shows all three urgency states at once. The
			# board warns at 5 minutes and goes critical at 10 (`WARN_AFTER`/`LATE_AFTER` in
			# rms_kds.bundle.jsx), so this 1-19 minute spread straddles both. A wider spread
			# looks more dramatic and is worse: every card goes critical and the colour
			# stops distinguishing anything. Re-run `reseed_service` once the board has aged
			# past the thresholds.
			add_to_date(now_datetime(), minutes=-(1 + offset * 3)),
			random.choice(servers),
			WALK_IN,
			guests,
			_compose_order_items(pool, guests),
			settle=False,
		)

		_backdate_tickets(order.name, order.order_time)

		# The oldest two tables are further along: their starters are already out.
		if offset >= len(live) - 2:
			_advance_tickets(order.name)

	frappe.db.commit()  # nosemgrep - seeder/maintenance script, not a request cycle
	return shift.name


def _backdate_tickets(order, order_time):
	"""Move each ticket's `fired_at` back to when its order was actually placed.

	`fire_kitchen_tickets` stamps `fired_at = now_datetime()` unconditionally, so seven
	orders inserted in one loop all read the same age however their `order_time` is
	staggered — and the KDS ages tickets off `fired_at`. Without this the board shows seven
	tickets at an identical 0:05 and nothing is ever late, which is precisely the state the
	screen exists to make visible.
	"""
	for ticket in frappe.get_all("RMS KDS Ticket", filters={"order": order}, pluck="name"):
		frappe.db.set_value("RMS KDS Ticket", ticket, "fired_at", order_time, update_modified=False)


def _advance_tickets(order):
	"""Move a ticket's appetiser line through Preparing to Ready.

	Driven through `update_item_status` rather than by writing the field, so the ticket
	rollup and the realtime publish behave exactly as they do in service.
	"""
	from rms.api.kds import update_item_status

	for ticket in frappe.get_all("RMS KDS Ticket", filters={"order": order}, pluck="name"):
		doc = frappe.get_doc("RMS KDS Ticket", ticket)
		for row in doc.items:
			if row.course != "Appetizer":
				continue
			try:
				# (ticket, status, item_row) — the row is the *third* argument.
				update_item_status(ticket, "Preparing", item_row=row.name)
				update_item_status(ticket, "Ready", item_row=row.name)
			except Exception as exc:  # demo state, never worth failing the seed
				print(f"    ticket {ticket}: {exc}")


def _seed_staff_shifts(outlet, company, employees, pos_shift):
	"""Yesterday's completed rota plus today's crew still on the floor.

	Both halves are needed: a closed shift is the only one that carries `hours_worked` and
	`labour_cost` (the controller zeroes them while a shift is open), and an open one is the
	only thing that makes the staff screen show anyone on duty.
	"""
	if frappe.db.count("RMS Staff Shift", {"outlet": outlet}):
		return

	yesterday = add_days(getdate(), -1)

	for _full_name, local, staff_role, _rms_role, rate in STAFF:
		email = f"{local}@shadhona.test"
		employee = employees.get(email)

		closed = frappe.get_doc(
			{
				"doctype": "RMS Staff Shift",
				"outlet": outlet,
				"company": company,
				"user": email,
				"employee": employee,
				"staff_role": staff_role,
				"hourly_rate": rate,
				"clock_in": get_datetime(f"{yesterday} 11:30:00"),
				"clock_out": get_datetime(f"{yesterday} 23:15:00"),
			}
		)
		closed.flags.ignore_permissions = True
		closed.insert()

		# The kitchen brigade and the manager are in early; the front of house is not all on
		# at once, so two servers stay off shift and the rota does not look auto-generated.
		if local in ("tanvir", "mitu"):
			continue

		open_shift = frappe.get_doc(
			{
				"doctype": "RMS Staff Shift",
				"outlet": outlet,
				"company": company,
				"user": email,
				"employee": employee,
				"staff_role": staff_role,
				"hourly_rate": rate,
				"clock_in": add_to_date(now_datetime(), hours=-3),
				"pos_shift_session": pos_shift if staff_role == "Cashier" else None,
			}
		)
		open_shift.flags.ignore_permissions = True
		open_shift.insert()


def _seed_reservations(outlet, company):
	if frappe.db.count("RMS Reservation", {"outlet": outlet}):
		return

	areas = frappe.get_all("RMS Floor Area", filters={"outlet": outlet}, pluck="name")
	tables = frappe.get_all(
		"RMS Dining Table", filters={"outlet": outlet}, fields=["name", "seating_capacity"]
	)

	bookings = [
		("Ayesha Siddiqua", "01711000101", 4, 1, 19, "Confirmed", "Window table if possible"),
		("Kamrul Hasan", "01711000102", 2, 1, 20, "Confirmed", None),
		("Sadia Afrin", "01711000103", 6, 1, 20, "Confirmed", "Birthday — cake at 9pm"),
		("Rezaul Karim", "01711000104", 8, 2, 19, "Confirmed", "Corporate dinner, one bill"),
		("Tasnim Rahman", "01711000105", 3, 2, 21, "Draft", None),
		("Mahbub Alam", "01711000106", 2, 3, 13, "Confirmed", "Quiet corner"),
		("Nadia Chowdhury", "01711000107", 5, -1, 20, "Completed", None),
		("Shafiq Islam", "01711000108", 2, -1, 19, "No Show", None),
	]

	for guest, mobile, party, day_offset, hour, status, note in bookings:
		fits = [t.name for t in tables if t.seating_capacity >= party] or [tables[0].name]
		doc = frappe.get_doc(
			{
				"doctype": "RMS Reservation",
				"outlet": outlet,
				"company": company,
				"guest_name": guest,
				"contact_mobile": mobile,
				"customer": guest if frappe.db.exists("Customer", guest) else None,
				"party_size": party,
				"reservation_datetime": add_to_date(
					get_datetime(f"{add_days(getdate(), day_offset)} {hour:02d}:00:00"), minutes=0
				),
				"duration_minutes": 90,
				"grace_period_minutes": 15,
				"floor_area": random.choice(areas),
				"dining_table": random.choice(fits),
				"status": status,
				"special_requests": note,
			}
		)
		doc.flags.ignore_permissions = True
		doc.insert()


def _seed_waitlist(outlet):
	if frappe.db.count("RMS Waitlist", {"outlet": outlet, "status": ("in", ("Waiting", "Notified"))}):
		return

	entries = [
		("Rumana Parvin", "01711000109", 2, 15, "Waiting", 12),
		("Arif Mahmud", "01711000110", 4, 25, "Waiting", 8),
		("Sharmin Sultana", "01711000111", 3, 20, "Notified", 22),
		("Zahid Hasan", "01711000112", 5, 35, "Waiting", 3),
	]

	for guest, mobile, party, quoted, status, minutes_ago in entries:
		doc = frappe.get_doc(
			{
				"doctype": "RMS Waitlist",
				"outlet": outlet,
				"guest_name": guest,
				"contact_mobile": mobile,
				"party_size": party,
				"quoted_wait_minutes": quoted,
				"status": status,
				"joined_at": add_to_date(now_datetime(), minutes=-minutes_ago),
				"notified_at": add_to_date(now_datetime(), minutes=-2) if status == "Notified" else None,
			}
		)
		doc.flags.ignore_permissions = True
		doc.insert()


# ==================================================================== report ===


def _report(outlets):
	print("\n" + "=" * 62)
	for outlet in outlets:
		print(f"{outlet}")
		for doctype in (
			"RMS Floor Area",
			"RMS Dining Table",
			"RMS KDS Station",
			"RMS Printer",
			"RMS Order",
			"RMS Reservation",
			"RMS Waitlist",
		):
			print(f"    {doctype:22s} {frappe.db.count(doctype, {'outlet': outlet})}")

	print("\nshared")
	print(f"    menu items             {len(MENU)}")
	print(f"    ingredients            {len(RAW_MATERIALS)}")
	print(f"    recipes                {frappe.db.count('RMS Recipe')}")
	print(f"    items with a photo     {frappe.db.count('Item', {'image': ('!=', '')})}")
	print(f"    customers              {frappe.db.count('Customer')}")
	print(f"    sales invoices         {frappe.db.count('Sales Invoice', {'docstatus': 1})}")
	print(f"    stock entries          {frappe.db.count('Stock Entry', {'docstatus': 1})}")
	print("=" * 62)


def reseed_service(outlet=None):
	"""Clear the live orders and lay on a fresh mid-service state.

	Iterating on how the floor plan and the KDS look does not need the fortnight of history
	rebuilt — that takes minutes and never changes. This throws away only what is on the
	floor right now.
	"""
	outlet = outlet or OUTLETS[0]["name"]
	company = frappe.db.get_value("RMS Restaurant Outlet", outlet, "company")
	random.seed(SEED)

	for name in frappe.get_all(
		"RMS Order",
		filters={"outlet": outlet, "docstatus": 1, "status": ("in", ("In Progress", "Ready"))},
		pluck="name",
	):
		doc = frappe.get_doc("RMS Order", name)
		doc.flags.ignore_permissions = True
		doc.cancel()

	frappe.db.commit()  # nosemgrep - seeder/maintenance script, not a request cycle
	_drain_job_queue()

	users = [f"{row[1]}@shadhona.test" for row in STAFF]
	shift = _seed_live_service(outlet, company, users)
	frappe.db.commit()  # nosemgrep - seeder/maintenance script, not a request cycle

	print(f"reseeded service at {outlet} (shift {shift})")
	return shift


def _cancel_all(doctype, batch=40):
	"""Cancel every submitted document of `doctype`, newest first.

	Newest first because cancelling in creation order would try to reverse the opening
	Material Receipt while the Material Issues that consumed it are still live, which
	ERPNext rejects as negative stock. The queue is drained every `batch` documents because
	each cancelled stock document enqueues a repost — see :func:`_drain_job_queue`.
	"""
	names = frappe.get_all(doctype, filters={"docstatus": 1}, pluck="name", order_by="creation desc")

	for index, name in enumerate(names, start=1):
		doc = frappe.get_doc(doctype, name)
		doc.flags.ignore_permissions = True
		doc.cancel()

		if index % batch == 0:
			frappe.db.commit()  # nosemgrep - seeder/maintenance script, not a request cycle
			_drain_job_queue()

	if names:
		frappe.db.commit()  # nosemgrep - seeder/maintenance script, not a request cycle
		_drain_job_queue()
		print(f"  cancelled {len(names)} {doctype}")


def wipe():
	"""Clear **all** RMS operational data on the site, newest dependency first.

	Read that again: this is not scoped to what :func:`seed` created. It cancels every
	submitted Sales Invoice, Stock Entry, RMS Order and shift on the site and deletes every
	outlet, table, station, printer and recipe — including `rms.tests.fixtures`' own
	`_RMS Test Bistro` and any hand-made records. Two consequences worth knowing before you
	run it on a site you care about:

	- ERPNext deletes the Loyalty Point Entries attached to an invoice when that invoice is
	  cancelled, so the browser suite's member loses its balance and `pos_flow.mjs` fails at
	  the loyalty step. Re-run `rms.tests.seed_demo.seed` afterwards to top it back up.
	- Items, Customers, Employees, Users and the chart of accounts are left alone, so a
	  re-seed reuses them rather than rebuilding.

	Provided because the usual way to retry a seed is to start from nothing, and doing that
	by hand across sixteen doctypes is where mistakes happen. Accounting documents are
	cancelled before deletion, as ERPNext requires.
	"""
	for doctype in ("Sales Invoice", "Stock Entry", "POS Invoice"):
		if not frappe.db.exists("DocType", doctype):
			continue

		# Newest first. Cancelling in creation order would try to reverse the opening
		# Material Receipt while the Material Issues that consumed it are still live, which
		# ERPNext rejects as negative stock.
		_cancel_all(doctype)

	# RMS's own submittables, in dependency order: an order cannot be deleted while
	# submitted, and a shift refuses to cancel while a submitted order still points at it.
	for doctype in ("RMS Order", "RMS POS Shift Session"):
		_cancel_all(doctype)

	frappe.db.commit()  # nosemgrep - seeder/maintenance script, not a request cycle

	for doctype in (
		"RMS KDS Ticket",
		"RMS Order",
		"RMS POS Shift Session",
		"RMS Staff Shift",
		"RMS Reservation",
		"RMS Waitlist",
		"RMS Printer",
		"RMS KDS Station",
		"RMS Dining Table",
		"RMS Floor Area",
		"RMS Recipe",
		"RMS Restaurant Outlet",
	):
		for name in frappe.get_all(doctype, pluck="name"):
			frappe.delete_doc(doctype, name, force=True, ignore_permissions=True, delete_permanently=True)

	frappe.db.commit()  # nosemgrep - seeder/maintenance script, not a request cycle
	print("wiped RMS demo data (items, customers and accounts left in place)")
