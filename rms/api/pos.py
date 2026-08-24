# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""POS endpoints.

Endpoint paths here are a published contract (SRS.md §4.1) — do not rename them.
"""

import json

import frappe
from frappe import _
from frappe.utils import cint, flt, now_datetime

from rms.api import loyalty


def _parse(payload):
	"""Accept either a JSON string (HTTP) or an already-decoded dict (server-side)."""
	if isinstance(payload, str):
		return json.loads(payload)
	return payload


def _check_outlet_access(outlet):
	if not outlet:
		frappe.throw(_("Outlet is required."))

	if not frappe.has_permission("RMS Restaurant Outlet", doc=outlet):
		raise frappe.PermissionError(_("Not permitted on outlet {0}.").format(outlet))


# --------------------------------------------------------------- bootstrap ---


@frappe.whitelist()
def get_pos_init_data(outlet: str):
	"""Everything a POS terminal needs to start: config, shift, catalogue, floor."""
	_check_outlet_access(outlet)

	outlet_doc = frappe.get_cached_doc("RMS Restaurant Outlet", outlet)
	if not outlet_doc.is_active:
		frappe.throw(_("Outlet {0} is not active.").format(outlet))

	return {
		"outlet": {
			"name": outlet_doc.name,
			"outlet_name": outlet_doc.outlet_name,
			"company": outlet_doc.company,
			"currency": outlet_doc.currency,
			"warehouse": outlet_doc.warehouse,
			"default_customer": outlet_doc.default_customer,
			"apply_service_charge": outlet_doc.apply_service_charge,
			"service_charge_percentage": outlet_doc.service_charge_percentage,
		},
		"active_shift": get_active_shift(outlet),
		"item_groups": get_item_groups(outlet),
		"items": get_menu_items(outlet),
		"floor_areas": frappe.get_all(
			"RMS Floor Area",
			filters={"outlet": outlet, "is_active": 1},
			fields=["name", "area_name", "display_order"],
			order_by="display_order asc, area_name asc",
		),
		"tables": frappe.get_all(
			"RMS Dining Table",
			filters={"outlet": outlet, "is_active": 1},
			fields=[
				"name",
				"table_number",
				"floor_area",
				"seating_capacity",
				"shape",
				"status",
				"current_active_order",
				"occupied_since",
				"current_server",
				"pos_x",
				"pos_y",
			],
			order_by="floor_area asc, table_number asc",
		),
		"kds_stations": frappe.get_all(
			"RMS KDS Station",
			filters={"outlet": outlet, "is_active": 1},
			fields=["name", "station_name", "is_default"],
		),
		"modes_of_payment": get_modes_of_payment(outlet_doc.company),
	}


def get_active_shift(outlet, user=None):
	return frappe.db.get_value(
		"RMS POS Shift Session",
		{
			"outlet": outlet,
			"user": user or frappe.session.user,
			"status": "Open",
			"docstatus": 1,
		},
		["name", "opening_float_cash", "opening_time"],
		as_dict=True,
	)


def get_modes_of_payment(company):
	"""Tenders that can actually post for this company, Cash first.

	A Mode of Payment with no account for the company makes ERPNext reject the Sales
	Invoice at submit, so offering it to a cashier can only ever produce a failed sale
	after the guest has already handed over money. Filtering here means the POS cannot
	present a tender it is unable to settle.
	"""
	return frappe.db.sql(
		"""
		SELECT mop.name, mop.type, mopa.default_account
		FROM `tabMode of Payment` mop
		INNER JOIN `tabMode of Payment Account` mopa ON mopa.parent = mop.name
		WHERE mop.enabled = 1
		  AND mopa.company = %(company)s
		  AND IFNULL(mopa.default_account, '') != ''
		ORDER BY CASE WHEN mop.type = 'Cash' THEN 0 ELSE 1 END, mop.name
		""",
		{"company": company},
		as_dict=True,
	)


def get_item_groups(outlet):
	"""Item groups that actually have sellable items, in menu order."""
	return frappe.db.sql(
		"""
		SELECT DISTINCT ig.name, ig.name AS item_group
		FROM `tabItem Group` ig
		INNER JOIN `tabItem` i ON i.item_group = ig.name
		WHERE i.disabled = 0 AND i.is_sales_item = 1
		ORDER BY ig.name
		""",
		as_dict=True,
	)


def resolve_price_list(outlet_doc):
	"""The Price List this outlet actually sells at.

	``RMS Restaurant Outlet.selling_price_list`` is optional, but ``Sales Invoice`` requires
	one — pass an empty value and ERPNext raises a MandatoryError naming
	``selling_price_list, price_list_currency, plc_conversion_rate``, which says nothing
	about the outlet and appears only at settlement, after the guest has paid.

	Resolved in one place so the menu the cashier sees and the invoice that gets posted
	always price from the same list. Falling back in only one of the two would show one
	price and charge another.
	"""
	if outlet_doc.selling_price_list:
		return outlet_doc.selling_price_list

	if outlet_doc.pos_profile:
		from_profile = frappe.db.get_value("POS Profile", outlet_doc.pos_profile, "selling_price_list")
		if from_profile:
			return from_profile

	default = frappe.db.get_single_value("Selling Settings", "selling_price_list")
	if default:
		return default

	return frappe.db.get_value("Price List", {"selling": 1, "enabled": 1}, "name")


def get_menu_items(outlet):
	"""Sellable items with price-list rates resolved in one pass."""
	outlet_doc = frappe.get_cached_doc("RMS Restaurant Outlet", outlet)
	price_list = resolve_price_list(outlet_doc)

	items = frappe.get_all(
		"Item",
		filters={"disabled": 0, "is_sales_item": 1},
		fields=[
			"name",
			"item_code",
			"item_name",
			"item_group",
			"stock_uom",
			"standard_rate",
			"image",
			"description",
		],
		order_by="item_name asc",
	)

	prices = {}
	if price_list and items:
		for row in frappe.get_all(
			"Item Price",
			filters={"price_list": price_list, "selling": 1},
			fields=["item_code", "price_list_rate"],
		):
			prices[row.item_code] = flt(row.price_list_rate)

	for item in items:
		item["rate"] = prices.get(item["item_code"], flt(item["standard_rate"]))

	return items


# ------------------------------------------------------------------ orders ---


@frappe.whitelist()
def submit_pos_order(order_payload: str | dict):
	"""Create and submit an RMS Order; settle it if the payload carries payments.

	Honours ``idempotency_key``: replaying the same payload returns the original
	order instead of creating a duplicate (NFR-06, EC-04).
	"""
	data = _parse(order_payload)
	_check_outlet_access(data.get("outlet"))

	existing = _find_by_idempotency_key(data.get("idempotency_key"))
	if existing:
		return _order_result(existing, duplicate=True)

	order = build_order(data)
	order.insert()
	order.submit()

	if data.get("payments"):
		# Tip and redeemed points travel with the tender. A terminal that took them while
		# offline has already handed the guest a receipt showing both, so dropping them on
		# replay would leave the drawer over and the guest's points unspent.
		settle_order(
			order.name,
			data["payments"],
			tip_amount=data.get("tip_amount"),
			redeem_points=data.get("redeem_points"),
			_internal=True,
		)
		order.reload()

	return _order_result(order)


def _find_by_idempotency_key(key):
	if not key:
		return None

	name = frappe.db.get_value("RMS Order", {"idempotency_key": key}, "name")
	return frappe.get_doc("RMS Order", name) if name else None


def build_order(data):
	order = frappe.new_doc("RMS Order")
	order.update(
		{
			"outlet": data.get("outlet"),
			"order_type": data.get("order_type") or "Dine-In",
			"dining_table": data.get("table"),
			"guest_count": data.get("guest_count"),
			"shift_session": data.get("shift_session") or _require_shift(data.get("outlet")),
			"customer": data.get("customer"),
			"contact_mobile": data.get("contact_mobile"),
			"discount_amount": flt(data.get("discount_amount")),
			"idempotency_key": data.get("idempotency_key"),
		}
	)

	for item in data.get("items") or []:
		order.append(
			"items",
			{
				"item_code": item["item_code"],
				"qty": flt(item.get("qty")) or 1,
				"rate": flt(item.get("rate")),
				"course": item.get("course") or "Main Course",
				"seat_number": item.get("seat_number"),
				"special_instructions": item.get("special_instructions"),
			},
		)

	# Modifiers arrive nested under their item in the payload but are stored flat,
	# keyed by the 1-based index of the item row they belong to.
	for idx, item in enumerate(data.get("items") or [], start=1):
		for mod in item.get("modifiers") or []:
			order.append(
				"item_modifiers",
				{
					"item_row_idx": idx,
					"modifier_item": mod["modifier_item"],
					"qty": flt(mod.get("qty")) or 1,
					"rate": flt(mod.get("rate")),
				},
			)

	return order


def _require_shift(outlet):
	shift = get_active_shift(outlet)
	if not shift:
		frappe.throw(_("No open shift for {0} at outlet {1}.").format(frappe.session.user, outlet))
	return shift.name


def _order_result(order, duplicate=False):
	return {
		"status": "success",
		"duplicate": duplicate,
		"order_id": order.name,
		"invoice_id": order.sales_invoice,
		"grand_total": flt(order.grand_total),
		"paid_amount": flt(order.paid_amount),
		"outstanding_amount": flt(order.outstanding_amount),
		"change_amount": flt(order.change_amount),
		"order_status": order.status,
	}


@frappe.whitelist()
def settle_order(
	order: str,
	payments: str | list,
	tip_amount: float | None = None,
	redeem_points: int | None = None,
	_internal: bool = False,
):
	"""Record tenders against a submitted order and post the Sales Invoice."""
	payments = _parse(payments)
	doc = frappe.get_doc("RMS Order", order)

	if tip_amount is not None:
		doc.tip_amount = flt(tip_amount)

	if not _internal:
		_check_outlet_access(doc.outlet)

	if doc.docstatus != 1:
		frappe.throw(_("Order {0} must be submitted before it can be settled.").format(order))

	if doc.sales_invoice:
		frappe.throw(_("Order {0} is already settled by invoice {1}.").format(order, doc.sales_invoice))

	# A round the guest added is priced and on the bill, so settling now would charge them
	# for food the kitchen never saw. Refused rather than silently voided or silently
	# cooked: which of those is right is the cashier's call, and it takes one tap either
	# way from the board or the QR report.
	pending = _pending_rows(doc)
	if pending:
		frappe.throw(
			_(
				"Order {0} has {1} item(s) a guest added that nobody has approved yet. Approve or remove them before taking payment."
			).format(order, len(pending))
		)

	doc.set("payments", [])
	for payment in payments:
		doc.append(
			"payments",
			{
				"mode_of_payment": payment["mode_of_payment"],
				"amount": flt(payment["amount"]),
				"reference_no": payment.get("reference_no"),
			},
		)

	# Resolve the redemption before totals, since points reduce what must be tendered.
	doc.calculate_totals()
	if cint(redeem_points):
		company = frappe.db.get_value("RMS Restaurant Outlet", doc.outlet, "company")
		points, amount = loyalty.resolve_redemption(
			doc.customer, company, redeem_points, doc.get_total_payable()
		)
		doc.loyalty_points_redeemed = points
		doc.loyalty_amount = amount

	doc.calculate_totals()
	payable = doc.get_total_payable()
	if flt(doc.paid_amount) < payable:
		frappe.throw(_("Tendered {0} is less than the total {1}.").format(flt(doc.paid_amount), payable))

	invoice = create_sales_invoice_from_rms_order(doc)

	doc.db_set("sales_invoice", invoice.name)
	doc.db_set("tip_amount", flt(doc.tip_amount))
	doc.db_set("loyalty_program", invoice.get("loyalty_program"))
	doc.db_set("loyalty_points_redeemed", cint(doc.loyalty_points_redeemed))
	doc.db_set("loyalty_amount", flt(doc.loyalty_amount))
	doc.db_set("paid_amount", doc.paid_amount)
	doc.db_set("change_amount", doc.change_amount)
	doc.db_set("outstanding_amount", 0)
	doc.db_set("status", "Paid")
	doc.save()

	post_tip_liability(doc)
	_release_table_after_payment(doc)

	return {
		"status": "success",
		"order_id": doc.name,
		"invoice_id": invoice.name,
		"change_amount": flt(doc.change_amount),
	}


# ------------------------------------------------------------ add a round ---


@frappe.whitelist()
def add_order_items(order: str, items: str | list, idempotency_key: str | None = None):
	"""Append items to an order that has already gone to the kitchen (FR-03).

	The second round: drinks first, mains twenty minutes later. Odoo supports this in
	restaurant mode and fires only the delta — `getOrderChanges` diffs the order against
	`last_order_preparation_change` and sends the kitchen just what changed. Here the
	equivalent is per-row: `RMS Order Item.is_fired`, which `fire_kitchen_tickets` has always
	skipped. Appending rows and saving is enough; `RMSOrder.on_update_after_submit` fires
	exactly the new ones.

	``items`` is the same shape ``build_order`` consumes, so the POS reuses its own payload
	builder rather than a second format being invented for this path.
	"""
	items = _parse(items)
	doc = frappe.get_doc("RMS Order", order)
	_check_outlet_access(doc.outlet)

	if not items:
		frappe.throw(_("Add at least one item."))

	if doc.docstatus != 1:
		frappe.throw(_("Order {0} must be submitted before items can be added.").format(order))

	if doc.sales_invoice:
		frappe.throw(
			_("Order {0} is already settled by invoice {1}; start a new order.").format(
				order, doc.sales_invoice
			)
		)

	# A double-tapped round charges the guest twice and cooks it twice, so guard it the same
	# way a split is guarded. `add_batch` is stamped on every row this call creates.
	if idempotency_key and frappe.db.exists("RMS Order Item", {"add_batch": idempotency_key}):
		doc.reload()
		return _added_result(doc, duplicate=True)

	# You cannot sell under a shift that is not open, even onto a bill that predates it.
	_require_shift(doc.outlet)

	for item in items:
		row = doc.append(
			"items",
			{
				"item_code": item["item_code"],
				"qty": flt(item.get("qty")) or 1,
				"rate": flt(item.get("rate")),
				"course": item.get("course") or "Main Course",
				"seat_number": item.get("seat_number"),
				"special_instructions": item.get("special_instructions"),
				"add_batch": idempotency_key,
			},
		)

		# `row.idx` is the position in the *final* table, which is what modifiers are joined
		# on (see `calculate_modifiers`) — not the index of this item within the payload.
		# Appending is safe here only because a split flags its moved rows instead of
		# deleting them, so no existing `idx` ever shifts underneath these.
		for mod in item.get("modifiers") or []:
			doc.append(
				"item_modifiers",
				{
					"item_row_idx": row.idx,
					"modifier_item": mod["modifier_item"],
					"qty": flt(mod.get("qty")) or 1,
					"rate": flt(mod.get("rate")),
				},
			)

	# The order keeps its original `shift_session`, unlike a split sibling which takes the
	# current one: a split is a new money event, a round extends a bill that already exists.
	doc.save()

	# Food is coming again, so a table marked Ready or Served is neither. `set_status` only
	# ever moves an order forward, and `before_update_after_submit` deliberately does not run
	# it, so this is set explicitly rather than left to drift.
	if doc.status in ("Ready", "Served"):
		doc.db_set("status", "In Progress", update_modified=False)
		doc.reload()

	return _added_result(doc, duplicate=False)


# ------------------------------------------------- guest orders, accepted ---


@frappe.whitelist()
def accept_guest_order(order: str):
	"""Take a guest's scanned order onto the floor (FR-12).

	Under `Menu + Ordering (Staff Approval)`, `rms.api.guest.place_order` only inserts: the
	order sits at docstatus 0, so no ticket is printed and no table is occupied until a
	human says so. This is that human's endpoint, and it is the deliberate divergence from
	Odoo, which has no approval step at all and gates an unattended order with payment
	instead.

	If the table already carries an open, unsettled bill the guest's lines are appended to
	it rather than becoming a second order. `RMS Dining Table.current_active_order` is a
	single Link, so a second submitted order on the same table overwrites it — the first
	stays submitted and In Progress but disappears from the floor plan, and the party ends
	up with two bills nobody can reconcile at the till. Merging is not a nicety here; it is
	the difference between one bill and a lost one.
	"""
	doc = frappe.get_doc("RMS Order", order)
	_check_outlet_access(doc.outlet)

	# `_check_outlet_access` only asserts read on the outlet, which RMS Kitchen Staff holds.
	# Accepting is a submit, so say that here rather than letting the framework raise two
	# frames deeper with no mention of what was being attempted.
	if not frappe.has_permission("RMS Order", "submit", doc=doc):
		raise frappe.PermissionError(_("You are not permitted to accept orders."))

	if doc.order_source != "QR":
		frappe.throw(_("Order {0} did not come from a table code.").format(order))

	if doc.docstatus == 2:
		frappe.throw(_("Order {0} is cancelled.").format(order))

	if doc.status == "Cancelled":
		frappe.throw(_("Order {0} was already turned down.").format(order))

	# A live bill carrying a round the guest added after it was accepted. Approving that is
	# this endpoint's other job, and it has to be tested before the duplicate check below —
	# the order is submitted, so that check would otherwise swallow it and the dessert would
	# sit unfired forever.
	if doc.docstatus == 1 and _pending_rows(doc):
		return _approve_pending_rows(doc)

	# Two managers on two terminals, or one impatient one. Neither may cook it twice.
	if doc.docstatus == 1:
		return {"status": "success", "duplicate": True, "order_id": doc.name, "merged_into": None}

	if doc.merged_into:
		return {
			"status": "success",
			"duplicate": True,
			"order_id": doc.merged_into,
			"merged_into": doc.merged_into,
		}

	target = _open_bill_on_table(doc)
	if target:
		return _merge_guest_order(doc, target)

	# Revenue belongs to the drawer that accepts it, not to whichever session happened to be
	# open when the phone hit send — a party can sit on a scanned menu straight through a
	# handover. `occupy_table` reads `server` for the floor plan's `current_server`, and left
	# as Guest it would name the guest as their own waiter.
	doc.shift_session = _require_shift(doc.outlet)
	doc.server = frappe.session.user
	# Stamped before the submit that fires the kitchen, so the recorded decision time is
	# when the human decided rather than when the tickets finished being written. `RMS QR
	# Orders` subtracts `order_time` from this to report how long the guest sat watching
	# "waiting for staff to confirm", which is the number that says whether the gate is
	# working or getting in the way.
	doc.qr_decided_at = now_datetime()
	doc.qr_decided_by = frappe.session.user
	doc.save()
	doc.submit()

	_publish_guest_order_resolved(doc.outlet, doc.name, "accepted")
	return {"status": "success", "duplicate": False, "order_id": doc.name, "merged_into": None}


def _pending_rows(doc):
	"""Rows a guest added to this bill that nobody has agreed to cook yet."""
	return [row for row in doc.items if cint(row.awaiting_approval) and not cint(row.is_voided)]


def _approve_pending_rows(doc):
	"""Let a round the guest added to a live bill through to the kitchen.

	Clearing the flag is the whole mechanism: `fire_kitchen_tickets` skips
	`awaiting_approval` the same way it skips rows already fired, so the save below sends
	exactly these lines and nothing that is already cooking. Same delta the second-round
	feature has always run on.
	"""
	rows = _pending_rows(doc)
	for row in rows:
		row.awaiting_approval = 0

	doc.save()

	# Food is coming again, so a bill someone had marked Ready or Served is neither.
	# `set_status` only moves an order forward and `before_update_after_submit` does not
	# run it, so this is set explicitly rather than left to drift.
	if doc.status in ("Ready", "Served"):
		doc.db_set("status", "In Progress", update_modified=False)

	doc.reload()
	_publish_guest_order_resolved(doc.outlet, doc.name, "accepted")
	return {
		"status": "success",
		"duplicate": False,
		"order_id": doc.name,
		"merged_into": None,
		"approved_items": len(rows),
	}


def _open_bill_on_table(draft):
	"""The table's live, unsettled order, or None. Settled or cancelled does not count."""
	if not draft.dining_table:
		return None

	name = frappe.db.get_value("RMS Dining Table", draft.dining_table, "current_active_order")
	if not name or name == draft.name:
		return None

	row = frappe.db.get_value("RMS Order", name, ["name", "docstatus", "sales_invoice"], as_dict=True)
	if not row or row.docstatus != 1 or row.sales_invoice:
		return None

	return row.name


def _guest_lines_payload(draft):
	"""Rebuild `add_order_items`' payload from the draft's *stored* rows.

	Every rate comes off a persisted row, which `rms.api.guest._priced_lines` resolved from
	the outlet's price list. That matters more than it looks: `add_order_items` honours a
	payload rate on purpose — a manager overriding a price at the till is a real workflow —
	so handing it anything a phone had touched would reintroduce, on the staff side, exactly
	the hole the guest module exists to close.

	Modifiers are re-keyed by `add_order_items` itself, which stamps `item_row_idx` from the
	new row's idx in the *target* order, so the draft's own numbering is correctly discarded.
	"""
	mods = {}
	for mod in draft.item_modifiers:
		mods.setdefault(cint(mod.item_row_idx), []).append(
			{"modifier_item": mod.modifier_item, "qty": flt(mod.qty), "rate": flt(mod.rate)}
		)

	return [
		{
			"item_code": row.item_code,
			"qty": flt(row.qty),
			"rate": flt(row.rate),
			"course": row.course,
			"special_instructions": row.special_instructions,
			"modifiers": mods.get(cint(row.idx), []),
		}
		for row in draft.items
	]


def _merge_guest_order(draft, target):
	# A deterministic key, not a fresh hash: a retried accept has to be caught by
	# `add_batch`, and the draft's own name is the only thing both attempts agree on.
	result = add_order_items(
		target,
		_guest_lines_payload(draft),
		idempotency_key=f"qr-accept-{draft.name}",
	)

	if draft.guest_notes:
		# The note the guest typed follows the food onto the bill it is now part of.
		# Otherwise it stays on a draft nobody opens again, which is where it has been
		# sitting since the field was added.
		frappe.get_doc(
			{
				"doctype": "Comment",
				"comment_type": "Info",
				"reference_doctype": "RMS Order",
				"reference_name": target,
				"content": _("Guest note from {0}: {1}").format(draft.name, draft.guest_notes),
			}
		).insert(ignore_permissions=True)

	# Stamped only once the append has succeeded. A failure leaves the draft untouched and
	# retryable; a half-succeeded one is caught by `add_batch` on the retry.
	draft.db_set("merged_into", target, update_modified=False)
	draft.db_set("status", "Merged", update_modified=False)
	draft.db_set("qr_decided_at", now_datetime(), update_modified=False)
	draft.db_set("qr_decided_by", frappe.session.user, update_modified=False)

	_publish_guest_order_resolved(draft.outlet, draft.name, "merged")
	return {
		"status": "success",
		"duplicate": bool(result.get("duplicate")),
		"order_id": target,
		"merged_into": target,
		"grand_total": result.get("grand_total"),
	}


@frappe.whitelist()
def reject_guest_order(order: str, reason: str | None = None):
	"""Turn a scanned order down — wrong table, kitchen closing, an item off.

	The draft is retired, not deleted. The guest's phone polls `get_order_status` by name,
	and an order that has vanished reads to them as a fault rather than as an answer; kept
	and flagged Cancelled it can say "please speak to a member of staff", which is the whole
	difference between rejecting and ignoring.
	"""
	doc = frappe.get_doc("RMS Order", order)
	_check_outlet_access(doc.outlet)

	if not frappe.has_permission("RMS Order", "write", doc=doc):
		raise frappe.PermissionError(_("You are not permitted to turn down orders."))

	if doc.order_source != "QR":
		frappe.throw(_("Order {0} did not come from a table code.").format(order))

	# Turning down a round on a live bill voids those lines instead of the order. The rest
	# of the meal is cooked and owed for; cancelling the document over a refused dessert
	# would take the whole thing down with it.
	if doc.docstatus == 1 and _pending_rows(doc):
		return _remove_pending_rows(doc, reason)

	if doc.docstatus != 0 or doc.merged_into:
		frappe.throw(_("Order {0} has already been accepted.").format(order))

	doc.db_set("status", "Cancelled", update_modified=False)
	doc.db_set("qr_decided_at", now_datetime(), update_modified=False)
	doc.db_set("qr_decided_by", frappe.session.user, update_modified=False)

	frappe.get_doc(
		{
			"doctype": "Comment",
			"comment_type": "Info",
			"reference_doctype": "RMS Order",
			"reference_name": doc.name,
			"content": _("Guest order turned down: {0}").format(reason or _("no reason given")),
		}
	).insert(ignore_permissions=True)

	_publish_guest_order_resolved(doc.outlet, doc.name, "rejected")
	return {"status": "success", "order_id": doc.name}


def _remove_pending_rows(doc, reason=None):
	"""Refuse a round without touching the food already cooking.

	Voided rather than deleted, for the same reason a split flags its moved rows: `idx` is
	what the flat modifier table joins on, so removing a row renumbers everything after it
	and silently re-points the modifiers that follow. `calculate_items` already zeroes a
	voided line's `net_amount`, so the guest is not billed for it.
	"""
	rows = _pending_rows(doc)
	for row in rows:
		row.awaiting_approval = 0
		row.is_voided = 1
		row.void_reason = reason or _("Guest round turned down")

	doc.save()

	frappe.get_doc(
		{
			"doctype": "Comment",
			"comment_type": "Info",
			"reference_doctype": "RMS Order",
			"reference_name": doc.name,
			"content": _("Guest round turned down ({0} line(s)): {1}").format(
				len(rows), reason or _("no reason given")
			),
		}
	).insert(ignore_permissions=True)

	doc.reload()
	_publish_guest_order_resolved(doc.outlet, doc.name, "rejected")
	return {"status": "success", "order_id": doc.name, "removed_items": len(rows)}


def _publish_guest_order_resolved(outlet, order, action):
	frappe.publish_realtime(  # nosemgrep - site-wide on purpose; each screen refetches its own outlet
		event="rms_guest_order_resolved",
		message={"outlet": outlet, "order": order, "action": action},
		after_commit=True,
	)


def _added_result(order, duplicate=False):
	return {
		"status": "success",
		"duplicate": duplicate,
		"order_id": order.name,
		"grand_total": flt(order.grand_total),
		"total_payable": order.get_total_payable(),
		"total_qty": flt(order.total_qty),
		"order_status": order.status,
	}


# -------------------------------------------------------------- bill split ---


@frappe.whitelist()
def get_order_for_payment(order: str):
	"""One submitted order, shaped for the screens that act on an existing bill.

	The POS builds its cart client-side and has never needed to read an order back. Three
	things do: taking payment on a bill fired to the kitchen earlier, splitting one, and
	adding a round to one. The name is narrower than the job by now — it predates the last
	two — but it is called from all three and renaming it buys nothing.
	"""
	doc = frappe.get_doc("RMS Order", order)
	_check_outlet_access(doc.outlet)

	modifiers = {}
	for mod in doc.item_modifiers:
		modifiers.setdefault(cint(mod.item_row_idx), []).append(
			{
				"modifier_item": mod.modifier_item,
				"modifier_name": mod.modifier_name,
				"qty": flt(mod.qty),
				"rate": flt(mod.rate),
				"amount": flt(mod.amount),
			}
		)

	return {
		"name": doc.name,
		"outlet": doc.outlet,
		"order_type": doc.order_type,
		"dining_table": doc.dining_table,
		"guest_count": cint(doc.guest_count),
		"customer": doc.customer,
		"customer_name": doc.customer_name,
		"status": doc.status,
		"split_from": doc.split_from,
		# So an allergy note survives onto the till screen, not just onto the board.
		"guest_notes": doc.guest_notes,
		"net_total": flt(doc.net_total),
		"service_charge_amount": flt(doc.service_charge_amount),
		"grand_total": flt(doc.grand_total),
		"total_payable": doc.get_total_payable(),
		"sales_invoice": doc.sales_invoice,
		"items": [
			{
				"name": row.name,
				"idx": row.idx,
				"item_code": row.item_code,
				"item_name": row.item_name,
				"qty": flt(row.qty),
				"rate": flt(row.rate),
				"net_amount": flt(row.net_amount),
				"seat_number": cint(row.seat_number),
				"course": row.course,
				"is_voided": cint(row.is_voided),
				"split_to_order": row.split_to_order,
				"modifiers": modifiers.get(row.idx, []),
			}
			for row in doc.items
		],
	}


@frappe.whitelist()
def split_order(order: str, lines: str | list, idempotency_key: str | None = None):
	"""Move part of a bill onto a sibling order that settles on its own (FR-03-003, EC-01).

	This is Odoo's model. `createSplittedOrder` there builds a second POS order, moves the
	selected line quantities into it, reduces or deletes them on the original, and lets both
	settle independently — there is no part-paid order anywhere in the flow. Copying that
	shape keeps ``RMS Order.sales_invoice`` a single Link, keeps stock depletion walking one
	invoice per set of items, and means no cash is ever collected against an unposted
	document.

	``lines`` is ``[{"item_row": <RMS Order Item.name>, "qty": <units to move>}]``.

	Two rules that are easy to get wrong:

	- **Moved rows are flagged, never deleted.** Modifiers are held flat and joined to their
	  item by ``item_row_idx`` (see ``RMSOrder.calculate_modifiers``), so deleting a row would
	  renumber every row after it and silently re-point every modifier that follows. Flagging
	  leaves ``idx`` alone. It also keeps ``RMS KDS Ticket.order_item_row`` pointing at a row
	  that still exists.
	- **The sibling inherits the kitchen state, not the kitchen ticket.** Copying
	  ``is_fired``/``fired_at``/``kds_station`` is what stops ``fire_kitchen_tickets`` cooking
	  the food a second time — Odoo carries ``last_order_preparation_change`` across for the
	  same reason. A line split before it ever reached the kitchen fires from the sibling.
	"""
	lines = _parse(lines)
	doc = frappe.get_doc("RMS Order", order)
	_check_outlet_access(doc.outlet)

	# A double-tapped Split button must not bill the table twice.
	existing = _find_by_idempotency_key(idempotency_key)
	if existing:
		return {"status": "success", "duplicate": True, "order_id": existing.name}

	if doc.docstatus != 1:
		frappe.throw(_("Order {0} must be submitted before it can be split.").format(order))

	if doc.sales_invoice:
		frappe.throw(
			_("Order {0} is already settled by invoice {1} and cannot be split.").format(
				order, doc.sales_invoice
			)
		)

	rows = {row.name: row for row in doc.items}
	moves = []
	for line in lines:
		row = rows.get(line.get("item_row"))
		if not row:
			frappe.throw(_("Row {0} is not on order {1}.").format(line.get("item_row"), order))

		if row.is_voided or row.split_to_order:
			frappe.throw(_("Row {0} is no longer billable on this order.").format(row.item_code))

		qty = flt(line.get("qty")) or flt(row.qty)
		if qty <= 0 or qty > flt(row.qty):
			frappe.throw(
				_("Cannot move {0} of {1} — the line has {2}.").format(qty, row.item_code, flt(row.qty))
			)

		moves.append((row, qty))

	if not moves:
		frappe.throw(_("Select at least one line to move onto the new bill."))

	modifiers_by_idx = {}
	for mod in doc.item_modifiers:
		modifiers_by_idx.setdefault(cint(mod.item_row_idx), []).append(mod)

	child = frappe.new_doc("RMS Order")
	child.update(
		{
			"outlet": doc.outlet,
			"order_type": doc.order_type,
			"dining_table": doc.dining_table,
			"guest_count": 1,
			"customer": doc.customer,
			"contact_mobile": doc.contact_mobile,
			"server": doc.server,
			"split_from": doc.name,
			"idempotency_key": idempotency_key,
			# The *current* shift, not the parent's. `get_expected_tenders` groups by
			# `shift_session`, so the money has to land in the shift that collects it —
			# a table opened before the handover is paid by whoever is on the drawer now.
			"shift_session": _require_shift(doc.outlet),
		}
	)

	for child_idx, (row, qty) in enumerate(moves, start=1):
		child.append(
			"items",
			{
				"item_code": row.item_code,
				"item_name": row.item_name,
				"qty": qty,
				"uom": row.uom,
				"rate": flt(row.rate),
				"course": row.course,
				"seat_number": row.seat_number,
				"special_instructions": row.special_instructions,
				"is_fired": row.is_fired,
				"fired_at": row.fired_at,
				"kds_station": row.kds_station,
				"kds_status": row.kds_status,
			},
		)

		# Modifiers follow their line pro-rata. Money and stock both stay conserved across
		# the pair; the cost is that one "no ice" on a 3-qty line reads as 0.333 on each
		# receipt when only part of the line moves.
		share = qty / flt(row.qty)
		for mod in modifiers_by_idx.get(row.idx, []):
			child.append(
				"item_modifiers",
				{
					"item_row_idx": child_idx,
					"modifier_item": mod.modifier_item,
					"modifier_name": mod.modifier_name,
					"qty": flt(mod.qty) * share,
					"rate": flt(mod.rate),
				},
			)

	child.insert()
	child.submit()

	# Now shrink the parent. `items` and `item_modifiers` are `allow_on_submit`, so this is
	# an ordinary edit-and-save; `RMSOrder.before_update_after_submit` recomputes the totals.
	for row, qty in moves:
		remaining = flt(row.qty) - qty
		share = remaining / flt(row.qty)

		for mod in modifiers_by_idx.get(row.idx, []):
			mod.qty = flt(mod.qty) * share

		if remaining > 0:
			row.qty = remaining
		else:
			row.split_to_order = child.name

	# Odoo decrements `customer_count` on the order left behind; the party that walked to the
	# till is no longer sitting at the original bill.
	doc.guest_count = max(1, cint(doc.guest_count) - 1)
	doc.save()

	frappe.get_doc(
		{
			"doctype": "Comment",
			"comment_type": "Info",
			"reference_doctype": "RMS Order",
			"reference_name": doc.name,
			"content": _("Split {0} onto {1}").format(
				", ".join(f"{flt(qty):g} x {row.item_code}" for row, qty in moves), child.name
			),
		}
	).insert(ignore_permissions=True)

	return {
		"status": "success",
		"duplicate": False,
		"order_id": child.name,
		"child_total": flt(child.grand_total),
		"child_payable": child.get_total_payable(),
		"parent_order": doc.name,
		"parent_total": flt(doc.grand_total),
		"parent_payable": doc.get_total_payable(),
	}


def post_tip_liability(order):
	"""Book the gratuity as money owed to staff, not as sales.

	The Sales Invoice only ever carries revenue, so without this the drawer would
	hold more cash than the books explain. Debit the tender account, credit the
	outlet's tip payable account; an RMS Tip Pool later clears the liability.
	"""
	tip = flt(order.tip_amount)
	if not tip:
		return None

	outlet = frappe.get_cached_doc("RMS Restaurant Outlet", order.outlet)
	if not outlet.tip_payable_account:
		frappe.msgprint(
			_("Tip of {0} recorded on {1} but not posted: outlet {2} has no Tip Payable Account.").format(
				tip, order.name, outlet.name
			),
			indicator="orange",
			alert=True,
		)
		return None

	cash_account = _get_mode_account(order.payments[0].mode_of_payment, outlet.company)
	if not cash_account:
		frappe.msgprint(
			_("Tip not posted: no account found for {0}.").format(order.payments[0].mode_of_payment),
			indicator="orange",
			alert=True,
		)
		return None

	entry = frappe.new_doc("Journal Entry")
	entry.update(
		{
			"voucher_type": "Journal Entry",
			"company": outlet.company,
			"posting_date": frappe.utils.getdate(order.order_time),
			"user_remark": _("Tip collected on RMS order {0}").format(order.name),
		}
	)
	entry.append(
		"accounts",
		{
			"account": cash_account,
			"debit_in_account_currency": tip,
			"cost_center": outlet.cost_center,
		},
	)
	entry.append(
		"accounts",
		{
			"account": outlet.tip_payable_account,
			"credit_in_account_currency": tip,
			"cost_center": outlet.cost_center,
		},
	)

	entry.flags.ignore_permissions = True
	entry.insert()
	entry.submit()
	return entry.name


def _get_mode_account(mode_of_payment, company):
	return frappe.db.get_value(
		"Mode of Payment Account",
		{"parent": mode_of_payment, "company": company},
		"default_account",
	)


def _split_family(order):
	"""Every order sharing this one's bill: the original, and everything split off it.

	Walks up to the root through ``split_from`` and back down again, so a sibling that was
	itself split further still resolves to the same family.
	"""
	root = order.name
	seen = set()
	parent = order.split_from
	while parent and parent not in seen:
		seen.add(parent)
		root = parent
		parent = frappe.db.get_value("RMS Order", parent, "split_from")

	family = {root}
	frontier = [root]
	while frontier:
		children = frappe.get_all("RMS Order", filters={"split_from": ("in", frontier)}, pluck="name")
		frontier = [name for name in children if name not in family]
		family.update(frontier)

	return family


def _release_table_after_payment(order):
	if not order.dining_table:
		return

	family = _split_family(order)
	current = frappe.db.get_value("RMS Dining Table", order.dining_table, "current_active_order")

	# The table is only ours to free if it still points at this bill. For a split bill that
	# means any member of the family — ownership stays with the order that took the table,
	# which may well be settled before the share that is paying now.
	if current not in family:
		return

	unpaid = frappe.get_all(
		"RMS Order",
		filters={
			"name": ("in", list(family)),
			"docstatus": 1,
			"status": ("not in", ("Paid", "Cancelled")),
		},
		pluck="name",
	)
	# Freeing the table on the first share paid would send it to Dirty, hand it to the next
	# party, and lose the screen the remaining guests are about to pay from.
	if unpaid:
		return

	frappe.db.set_value(
		"RMS Dining Table",
		order.dining_table,
		{"status": "Dirty", "current_active_order": None, "occupied_since": None},
	)


# ------------------------------------------------------- ERPNext invoicing ---


def create_sales_invoice_from_rms_order(rms_order):
	"""Post an RMS Order into ERPNext as a POS Sales Invoice.

	Money never bypasses ERPNext: this is the only place an RMS Order turns into
	revenue. Modifiers become their own invoice lines so item-level revenue and
	stock consumption stay accurate.
	"""
	outlet = frappe.get_cached_doc("RMS Restaurant Outlet", rms_order.outlet)

	if not outlet.pos_profile:
		frappe.throw(
			_(
				"Outlet {0} needs a POS Profile before orders can be invoiced. "
				"It supplies the payment accounts ERPNext posts tenders to."
			).format(outlet.name)
		)

	price_list = resolve_price_list(outlet)
	if not price_list:
		# Left to ERPNext this surfaces as "Value missing for Sales Invoice:
		# selling_price_list, price_list_currency, plc_conversion_rate" — at settlement,
		# after the guest has paid, naming neither the outlet nor what to do about it.
		frappe.throw(
			_(
				"No selling Price List is available for outlet {0}. Set one on the outlet, "
				"on its POS Profile, or as the default in Selling Settings."
			).format(outlet.name)
		)

	invoice = frappe.new_doc("Sales Invoice")
	invoice.update(
		{
			"company": outlet.company,
			"customer": rms_order.customer or outlet.default_customer,
			"posting_date": now_datetime().date(),
			"set_posting_time": 1,
			"is_pos": 1,
			"pos_profile": outlet.pos_profile,
			"selling_price_list": price_list,
			"currency": outlet.currency,
			"cost_center": outlet.cost_center,
			"update_stock": 0,
			"rms_order": rms_order.name,
		}
	)

	for item in rms_order.items:
		# A split sibling bills these now; leaving them here would charge for the food twice
		# and issue a second Stock Entry against the same portions.
		if item.is_voided or item.split_to_order:
			continue

		invoice.append(
			"items",
			{
				"item_code": item.item_code,
				"qty": flt(item.qty),
				"rate": flt(item.rate),
				"uom": item.uom,
				"warehouse": outlet.warehouse,
				"cost_center": outlet.cost_center,
			},
		)

	voided_rows = {i.name for i in rms_order.items if i.is_voided or i.split_to_order}
	for mod in rms_order.item_modifiers:
		if mod.order_item_row in voided_rows:
			continue

		invoice.append(
			"items",
			{
				"item_code": mod.modifier_item,
				"qty": flt(mod.qty),
				"rate": flt(mod.rate),
				"warehouse": outlet.warehouse,
				"cost_center": outlet.cost_center,
			},
		)

	if outlet.taxes_and_charges:
		invoice.taxes_and_charges = outlet.taxes_and_charges
		invoice.set_taxes()

	if outlet.apply_service_charge and flt(rms_order.service_charge_amount):
		invoice.append(
			"taxes",
			{
				"charge_type": "Actual",
				"account_head": outlet.service_charge_account,
				"description": _("Service Charge"),
				"tax_amount": flt(rms_order.service_charge_amount),
				"cost_center": outlet.cost_center,
			},
		)

	if flt(rms_order.discount_amount):
		invoice.apply_discount_on = "Grand Total"
		invoice.discount_amount = flt(rms_order.discount_amount)

	invoice.set("payments", [])
	for payment in rms_order.payments:
		invoice.append(
			"payments",
			{
				"mode_of_payment": payment.mode_of_payment,
				"amount": flt(payment.amount),
			},
		)

	# Points accrue only if the program is on the invoice, and redeeming needs the
	# redemption accounts — neither is populated server-side by ERPNext itself.
	loyalty.apply_loyalty(invoice, rms_order)

	invoice.flags.ignore_permissions = True
	invoice.insert()

	if outlet.auto_submit_sales_invoice:
		invoice.submit()

	return invoice


# ------------------------------------------------------------ offline sync ---


@frappe.whitelist()
def sync_offline_orders(orders: str | list):
	"""Batch-replay orders queued on a terminal while it was offline.

	Each order is committed independently so one bad payload cannot strand the rest,
	and ``idempotency_key`` makes the whole batch safe to retry (NFR-06, EC-23).

	Settlement rides along: a queued payload carries the tender under ``payments`` (plus
	optional ``tip_amount`` / ``redeem_points``), and :func:`submit_pos_order` posts the
	Sales Invoice in the same replay. Money changed hands at the terminal while it was
	offline, so an order that came back as an unpaid ticket would leave the drawer over.
	"""
	orders = _parse(orders)
	results = []

	for payload in orders:
		key = payload.get("idempotency_key")
		try:
			result = submit_pos_order(payload)
			frappe.db.commit()
			results.append({"idempotency_key": key, **result})
		except Exception as exc:
			frappe.db.rollback()
			frappe.log_error(
				title=f"RMS offline sync failed for {key}",
				message=frappe.get_traceback(),
			)
			results.append({"idempotency_key": key, "status": "error", "error": str(exc)})

	return {"synced": results}


# ------------------------------------------------------------------- voids ---


@frappe.whitelist()
def void_order_item(order: str, item_row: str, reason: str):
	"""Void a single line. Manager-only, always audited (FR-03-004, EC-02, EC-20)."""
	doc = frappe.get_doc("RMS Order", order)
	_check_outlet_access(doc.outlet)

	if "RMS Manager" not in frappe.get_roles() and "System Manager" not in frappe.get_roles():
		raise frappe.PermissionError(_("Only an RMS Manager may void an order item."))

	if not reason:
		frappe.throw(_("A void reason is required."))

	if doc.sales_invoice:
		frappe.throw(_("Order {0} is already invoiced and cannot be voided.").format(order))

	row = next((i for i in doc.items if i.name == item_row), None)
	if not row:
		frappe.throw(_("Row {0} is not on order {1}.").format(item_row, order))

	row.db_set("is_voided", 1, update_modified=False)
	row.db_set("void_reason", reason, update_modified=False)

	doc.reload()
	doc.calculate_totals()
	for field in (
		"net_total",
		"grand_total",
		"total_qty",
		"tax_amount",
		"service_charge_amount",
		"outstanding_amount",
	):
		doc.db_set(field, doc.get(field), update_modified=False)

	frappe.get_doc(
		{
			"doctype": "Comment",
			"comment_type": "Info",
			"reference_doctype": "RMS Order",
			"reference_name": order,
			"content": _("Voided {0} x {1} — {2}").format(row.qty, row.item_code, reason),
		}
	).insert(ignore_permissions=True)

	return {"status": "success", "grand_total": flt(doc.grand_total)}


# ------------------------------------------------------------ live orders ---


#: Statuses an order passes through while it still needs someone's attention. `Paid`
#: and `Cancelled` are closed; `Billed` is not — the guest has the bill but the table
#: is still occupied and the cashier still has to settle it.
OPEN_ORDER_STATUSES = ("Draft", "In Progress", "Ready", "Served", "Billed")


@frappe.whitelist()
def get_active_orders(outlet: str, limit: int = 12):
	"""Orders still in play at this outlet, newest first (FR-03).

	Feeds the strip along the top of the POS. A cashier working a counter has no
	other way to see that table 7's food went out nine minutes ago without leaving
	the till screen, and leaving the till screen mid-service is how orders get taken
	twice.

	Ages are computed here rather than in the browser because a terminal's clock is
	not to be trusted — tills get unplugged, and one with a wrong clock would report
	every ticket as fresh, which is exactly backwards from what this is for.
	"""
	_check_outlet_access(outlet)

	rows = frappe.get_all(
		"RMS Order",
		filters={
			"outlet": outlet,
			"docstatus": ["<", 2],
			"status": ["in", OPEN_ORDER_STATUSES],
		},
		fields=[
			"name",
			"status",
			"order_type",
			"order_source",
			# The board is the only screen a QR order's note ever reaches, and it is what
			# staff read before accepting it.
			"guest_notes",
			"dining_table",
			"total_qty",
			"grand_total",
			"order_time",
			# The board offers Pay and Split per card, and neither is possible on a draft:
			# `settle_order` and `split_order` both require a submitted order.
			"docstatus",
		],
		order_by="order_time desc",
		limit_page_length=cint(limit) or 12,
	)

	tables = {
		t.name: t.table_number
		for t in frappe.get_all(
			"RMS Dining Table",
			filters={"outlet": outlet},
			fields=["name", "table_number"],
		)
	}

	# Rounds a guest added to a bill that is already cooking. One grouped query for the
	# page rather than one per card — this runs on a 15s poll and on the till's 30s one.
	pending = {}
	if rows:
		# Counted in Python, not with a SQL function: `frappe.get_all` rejects one written
		# as a string in `fields`, and there are only ever a handful of unapproved rows.
		for parent in frappe.get_all(
			"RMS Order Item",
			filters={"parent": ("in", [r.name for r in rows]), "awaiting_approval": 1, "is_voided": 0},
			pluck="parent",
		):
			pending[parent] = pending.get(parent, 0) + 1

	now = now_datetime()
	for row in rows:
		row["table_number"] = tables.get(row.dining_table)
		row["age_minutes"] = int((now - row.order_time).total_seconds() // 60) if row.order_time else 0
		row["pending_items"] = pending.get(row.name, 0)

	return rows
