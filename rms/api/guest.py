# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""QR table ordering for guests — FR-12.

A guest scans the code on their table, gets the menu on their phone, and orders without
logging in. Everything here runs as **Guest**, which makes it the only untrusted entry
point in the app. Four rules follow, and none of them are optional:

1. **Prices are never read from the request.** :func:`rms.api.pos.build_order` honours a
   client-supplied ``rate`` — deliberate, because a manager overriding a price at the till
   is a real workflow. Exposed to the open internet that same behaviour sells a steak for
   1. This module therefore builds its own lines and resolves every rate, including
   modifier rates, from the outlet's price list. Odoo's ``pos_self_order`` controller does
   the same thing for the same reason, in as many words: *"Recompute all prices from newly
   created lines to ensure price correctness and avoid potential manipulation from the
   frontend."*
2. **Only menu items may be ordered.** Without a whitelist, ``item_code`` is a free choice
   over every Item on the site — raw ingredients, assets, anything. When the outlet
   restricts categories, that whitelist narrows, and it narrows for *ordering* as well as
   for display — see :func:`_guest_menu_items`.
3. **The token is the only credential.** It identifies the table *and* authorises ordering
   to it. It is never echoed back in a response, and every rejection returns the same
   message so the endpoint cannot be used to probe which tokens exist. Lookup is a plain
   indexed query rather than a constant-time compare — with 128 bits of
   ``secrets.token_hex`` behind it, guessing is the infeasible part, not timing.
4. **An order handle is not a capability.** ``place_order`` accepts the id of the guest's
   previous order so a second round lands on the same bill, which is how Odoo does it — its
   phone reuses the order ``uuid`` and the controller updates that record. A handle is
   still an id a stranger can type, so :func:`_guest_round_target` re-checks that it sits
   on *this* token's table before appending a single line to it.

Modes mirror Odoo's ``pos.config.self_ordering_mode`` (``nothing`` / ``consultation`` /
``mobile``). The fourth, ``Menu + Ordering (Staff Approval)``, is ours: Odoo's answer to an
unattended order reaching the kitchen is ``pay_after: each``, where the guest settles on
their phone and payment is the gate. That is not available here, because what is
deliberately *not* in this module is payment — a QR order is settled at the till by staff,
so no card details ever touch this path. Staff approval fills the same slot.
"""

import frappe
from frappe import _
from frappe.rate_limiter import rate_limit
from frappe.utils import cint, flt

from rms.api.pos import get_menu_items

#: A table can hold a party, and a party orders in rounds. Generous enough not to block a
#: real table, tight enough that a scripted client cannot flood the kitchen printer.
ORDER_RATE_LIMIT = 12
ORDER_RATE_WINDOW = 10 * 60

#: One scan should not be able to fire an unbounded ticket.
MAX_LINES = 40
MAX_QTY_PER_LINE = 20

#: Modes in which the page may take an order at all. Anything else is menu or nothing.
ORDERING_MODES = ("Menu + Ordering", "Menu + Ordering (Staff Approval)")

#: The mode an outlet is read as when its field is empty. Matches the DocType default and
#: `RMSRestaurantOutlet.validate_qr_ordering`, so a row that slipped past both still lands
#: on the cautious side rather than firing the kitchen.
DEFAULT_MODE = "Menu + Ordering (Staff Approval)"


def _mode(outlet):
	return outlet.qr_self_order_mode or DEFAULT_MODE


def _resolve_table(token):
	"""Token -> (table, outlet). Raises the same error for every failure mode.

	Distinguishing "no such token" from "table retired" from "QR ordering switched off"
	would let someone probe which tokens exist and what the restaurant is doing, so all of
	them look identical from outside.

	One consequence is accepted rather than worked around: ``Disabled`` also closes
	:func:`get_order_status`, so a guest with an order already in flight loses their status
	page the moment a manager switches the mode off. The mode is an emergency stop, and the
	alternative is a second, subtler gate in three places.
	"""
	if not token or not isinstance(token, str):
		raise frappe.PermissionError(_("This QR code is not valid."))

	name = frappe.db.get_value("RMS Dining Table", {"qr_token": token}, "name")
	if not name:
		raise frappe.PermissionError(_("This QR code is not valid."))

	table = frappe.get_doc("RMS Dining Table", name)
	outlet = frappe.get_cached_doc("RMS Restaurant Outlet", table.outlet)

	if not outlet.is_active or not table.is_active or _mode(outlet) == "Disabled":
		raise frappe.PermissionError(_("This QR code is not valid."))

	return table, outlet


def _qr_item_groups(outlet):
	"""Item Groups a guest may order from, or None meaning "no restriction".

	Descendants are resolved through the nested set rather than by walking upward the way
	``resolve_station_for_item`` does. The two answer opposite questions: routing asks
	"which ancestor of this item's group is configured", and this asks "which items fall
	under a configured group", so ``lft``/``rgt`` is the right tool.

	Odoo's pair is ``limit_categories`` + ``iface_available_categ_ids``, and the boolean is
	worth copying: it makes "show everything" an explicit state rather than an empty list
	that has to be guessed at. ``RMSRestaurantOutlet.validate_qr_ordering`` refuses the
	on-but-empty combination, so reaching here with the flag set means there is a list.
	"""
	if not outlet.qr_limit_categories:
		return None

	roots = [row.item_group for row in (outlet.qr_item_groups or []) if row.item_group]
	if not roots:
		return None

	allowed = set(roots)
	for name in roots:
		bounds = frappe.db.get_value("Item Group", name, ["lft", "rgt"], as_dict=True)
		if not bounds:
			continue
		allowed.update(
			frappe.get_all(
				"Item Group",
				filters={"lft": [">=", bounds.lft], "rgt": ["<=", bounds.rgt]},
				pluck="name",
			)
		)

	return allowed


def _guest_menu_items(outlet):
	"""The single source of truth for what a QR guest may see **and** order.

	:func:`get_menu` and :func:`_priced_lines` both go through here, and that is not a
	tidiness point. Filtering only the display leaves every hidden item orderable by anyone
	who opens the network tab and crafts a ``place_order`` call — the restriction would be
	decoration rather than a rule. ``test_a_hidden_item_cannot_be_ordered_by_crafting_a_request``
	is what holds it.

	``rms.api.pos.get_menu_items`` is deliberately untouched: the till still sees the whole
	catalogue, because a cashier ringing up an off-menu item is a real workflow and the till
	is not an untrusted entry point. Odoo's ``limit_categories`` restricts its POS too; this
	is a conscious divergence, recorded in OPERATIONS.md.
	"""
	rows = get_menu_items(outlet.name)
	allowed = _qr_item_groups(outlet)
	if allowed is None:
		return rows

	return [row for row in rows if row.get("item_group") in allowed]


# QR ordering is guest-facing by design; every entry point validates the table token.
# nosemgrep
@frappe.whitelist(allow_guest=True)
@rate_limit(limit=60, seconds=60)
def get_menu(token: str):
	"""Menu and table identity for a scanned code.

	Returns only what a phone needs to render an order screen. In particular it does not
	return the outlet's company, accounts, or any other table — a guest holding one token
	learns nothing about the rest of the restaurant. ``has_taxes`` is a boolean for that
	reason: which template is applied is internal configuration, and the page only needs to
	know whether to warn that the bill will be larger than the basket.
	"""
	table, outlet = _resolve_table(token)
	mode = _mode(outlet)

	items = [
		{
			"item_code": row["item_code"],
			"item_name": row["item_name"],
			"item_group": row["item_group"],
			"rate": flt(row["rate"]),
			"description": row.get("description"),
			"image": row.get("image"),
		}
		for row in _guest_menu_items(outlet)
	]

	return {
		"outlet_name": outlet.outlet_name,
		"currency": outlet.currency,
		"table_number": table.table_number,
		"accepting_orders": bool(_open_shift(outlet.name)),
		# Odoo's `consultation` mode: the menu is worth serving even when nothing may be
		# ordered from it, and the page drops its steppers and basket entirely.
		"can_order": mode in ORDERING_MODES,
		"requires_approval": mode == "Menu + Ordering (Staff Approval)",
		# The basket can only ever show a subtotal. Service charge and tax are applied by
		# `RMSOrder.calculate_totals` at insert, so without these the guest is quoted a
		# number lower than the bill they are handed.
		"apply_service_charge": bool(outlet.apply_service_charge),
		"service_charge_percentage": flt(outlet.service_charge_percentage),
		"has_taxes": bool(outlet.taxes_and_charges),
		"items": items,
		"groups": sorted({i["item_group"] for i in items if i["item_group"]}),
	}


def _open_shift(outlet):
	"""The till session a guest order will belong to, or None when the outlet is closed.

	A QR order still has to land in a shift: it is revenue that must reconcile against a
	drawer at close. No open shift means the restaurant is not trading, and the guest is
	told so rather than having the order silently vanish.

	``docstatus`` is filtered for the same reason ``pos.get_active_shift`` filters it, and
	the hole it closes is narrow but real: ``status`` is ``allow_on_submit``, so a draft
	amendment of an open shift carries ``status = "Open"`` at docstatus 0, and an order
	stamped against it would belong to a session that is never submitted and never
	reconciled.
	"""
	return frappe.db.get_value(
		"RMS POS Shift Session",
		{"outlet": outlet, "status": "Open", "docstatus": 1},
		"name",
	)


def _priced_lines(outlet, items):
	"""Rebuild the guest's basket from server-side truth.

	Only ``item_code``, ``qty``, ``modifier_item`` and free text survive from the request.
	Every price is looked up here; nothing the client sent about money is read at all.

	The menu is the *restricted* one, so a modifier whose Item Group falls outside the
	outlet's whitelist is refused along with the items. That is stricter than it needs to be
	today — the page sends no modifiers — but a restriction that applied to mains and not to
	extras would be a hole waiting for the modifier picker to arrive.
	"""
	if not isinstance(items, list) or not items:
		frappe.throw(_("Your order is empty."))

	if len(items) > MAX_LINES:
		frappe.throw(_("An order cannot have more than {0} lines.").format(MAX_LINES))

	menu = {row["item_code"]: flt(row["rate"]) for row in _guest_menu_items(outlet)}
	lines = []

	for raw in items:
		code = (raw or {}).get("item_code")
		if code not in menu:
			# Covers a typo, an item the outlet has hidden, and a deliberate attempt to order
			# a non-menu Item — all of which are "not on the menu" from where the guest sits.
			frappe.throw(_("{0} is not on the menu.").format(frappe.utils.escape_html(str(code))))

		qty = cint(raw.get("qty")) or 1
		if qty < 1 or qty > MAX_QTY_PER_LINE:
			frappe.throw(_("Quantity must be between 1 and {0}.").format(MAX_QTY_PER_LINE))

		modifiers = []
		for mod in raw.get("modifiers") or []:
			mod_code = (mod or {}).get("modifier_item")
			if mod_code not in menu:
				frappe.throw(_("{0} is not on the menu.").format(frappe.utils.escape_html(str(mod_code))))
			modifiers.append(
				{
					"modifier_item": mod_code,
					"qty": cint(mod.get("qty")) or 1,
					"rate": menu[mod_code],
				}
			)

		lines.append(
			{
				"item_code": code,
				"qty": qty,
				"rate": menu[code],
				"course": "Main Course",
				"special_instructions": (raw.get("special_instructions") or "")[:140],
				"modifiers": modifiers,
			}
		)

	return lines


def _guest_round_target(order, table):
	"""The guest's own unpaid order and what state it is in, or ``(None, None)``.

	Odoo's phone keeps the order ``uuid`` it was given and sends it back, so a second round
	updates that record instead of opening a second one. This is the same idea with the
	same payoff — one bill per table — and the same exposure: the handle arrives from an
	unauthenticated client, so it is an id anyone can type. The table check is the
	load-bearing one; without it a handle would be a way to append food to a stranger's
	bill from outside the building.

	Returns the order name and whether it is still ``pending`` — a draft nobody has
	accepted yet. The two cases are appended to differently:

	* **pending** — the whole order is waiting, so the round joins it plainly and the one
	  approval still to come covers everything. A party ordering in bursts while staff are
	  busy should cost one decision, not one per burst.
	* **accepted** — food is already cooking against this bill, so the round is appended
	  but flagged; see :func:`_append_round`.

	A settled bill is neither: the money is posted and its lines are on an invoice, so the
	next round has to start an order of its own.
	"""
	if not order:
		return None, None

	row = frappe.db.get_value(
		"RMS Order",
		order,
		["name", "docstatus", "status", "sales_invoice", "dining_table", "order_source"],
		as_dict=True,
	)
	if not row or row.sales_invoice or row.dining_table != table.name:
		return None, None

	if row.docstatus == 1:
		return row.name, False

	# A draft, but only a live one. `Merged` and `Cancelled` are resolved drafts — appending
	# to either would put food on an order staff have already dealt with, where nobody would
	# look for it again.
	if row.docstatus == 0 and row.status == "Draft" and row.order_source == "QR":
		return row.name, True

	return None, None


def _append_round(target, lines, idempotency_key, notes=None, awaiting=False):
	"""Add a guest's next round to a bill that is already with the kitchen.

	Reuses the rows/modifier mechanics of ``rms.api.pos.add_order_items`` rather than that
	function itself: it is whitelisted and gated on ``_check_outlet_access``, which Guest
	cannot pass and must not. What survives is the part that matters — appending rather
	than deleting keeps every existing ``idx`` stable, which is what the flat modifier
	table joins on, and ``on_update_after_submit`` fires only the rows that are not yet
	``is_fired``.
	"""
	doc = frappe.get_doc("RMS Order", target)

	# The order-level idempotency check in `place_order` cannot catch a retried round: no
	# new RMS Order is created, so there is no `idempotency_key` to find. `add_batch` on the
	# rows is what stops a flaky connection from cooking the round twice.
	if idempotency_key and frappe.db.exists("RMS Order Item", {"add_batch": idempotency_key}):
		doc.reload()
		return doc, True

	for line in lines:
		row = doc.append(
			"items",
			{
				"item_code": line["item_code"],
				"qty": line["qty"],
				"rate": line["rate"],
				"course": line["course"],
				"special_instructions": line["special_instructions"],
				"add_batch": idempotency_key,
				"awaiting_approval": 1 if awaiting else 0,
			},
		)
		for mod in line["modifiers"]:
			# `row.idx` is the position in the *final* table, which is what modifiers are
			# joined on — not the index of this line within the payload.
			doc.append("item_modifiers", {"item_row_idx": row.idx, **mod})

	if notes:
		# Appended, never replaced. A guest who mentioned an allergy on the first round and
		# asks for extra bread on the second must not silently lose the allergy — and the
		# field is the only place either of them exists.
		existing = (doc.guest_notes or "").strip()
		fresh = str(notes)[:280]
		doc.guest_notes = f"{existing}\n{fresh}".strip()[:280] if existing else fresh

	doc.flags.ignore_permissions = True
	doc.save(ignore_permissions=True)

	# Food is coming again, so a bill marked Ready or Served is neither — unless the round
	# is still waiting on a human, in which case nothing has been sent to the pass and the
	# bill is exactly where it was.
	if not awaiting and doc.status in ("Ready", "Served"):
		doc.db_set("status", "In Progress", update_modified=False)
		doc.reload()

	return doc, False


# QR ordering is guest-facing by design; every entry point validates the table token.
# nosemgrep
@frappe.whitelist(allow_guest=True)
@rate_limit(limit=ORDER_RATE_LIMIT, seconds=ORDER_RATE_WINDOW)
def place_order(
	token: str,
	items: str | list,
	idempotency_key: str | None = None,
	notes: str | None = None,
	order: str | None = None,
):
	"""Send a guest's basket to the restaurant. No payment: staff settle at the till.

	Runs with ``ignore_permissions`` because Guest can hold no role that may write an
	RMS Order — the token is what authorises this, and it was checked above.

	Three outcomes, decided by the outlet's mode and whether the phone carried a handle:

	* **Staff Approval** — ``insert()`` only. The order sits at docstatus 0, so
	  ``RMSOrder.on_submit`` never runs: no kitchen docket is printed and no table is
	  occupied until a human accepts it on the Active Orders board. Every round is its own
	  draft, because a second round is new food someone should see before it is cooked.
	* **Menu + Ordering, with a usable handle** — the lines join the guest's existing bill
	  and only the new ones fire. Odoo's behaviour, by Odoo's mechanism.
	* **Menu + Ordering, without one** — a new order, submitted immediately.

	``grand_total`` in the return is honest even on a draft: ``insert()`` runs ``validate``
	→ ``calculate_totals``, which already applies service charge and tax. The page shows
	this number rather than its own subtotal, which is the only way the guest is quoted what
	they will actually pay.
	"""
	table, outlet = _resolve_table(token)
	mode = _mode(outlet)

	if mode not in ORDERING_MODES:
		# Menu Only. The page hides its basket, so reaching here means a crafted request.
		frappe.throw(_("{0} is not taking orders from this page.").format(outlet.outlet_name))

	items = frappe.parse_json(items) if isinstance(items, str) else items

	shift = _open_shift(outlet.name)
	if not shift:
		frappe.throw(_("{0} is not taking orders right now.").format(outlet.outlet_name))

	lines = _priced_lines(outlet, items)
	approval = mode == "Menu + Ordering (Staff Approval)"

	if idempotency_key:
		existing = frappe.db.get_value(
			"RMS Order",
			{"idempotency_key": idempotency_key},
			["name", "docstatus", "status", "grand_total"],
			as_dict=True,
		)
		if existing:
			# A phone on a flaky connection retries; that must not double the kitchen's work.
			return {
				"status": "success",
				"order_id": existing.name,
				"duplicate": True,
				"pending_approval": existing.docstatus == 0 and existing.status == "Draft",
				"grand_total": flt(existing.grand_total),
				"table_number": table.table_number,
			}

	# A party orders in rounds, and every round after the first belongs on the bill the
	# first one opened. Which of the two append shapes applies depends on whether anyone
	# has looked at that bill yet:
	#
	#   pending draft  -> join it plainly; the approval still to come covers the lot
	#   accepted bill  -> join it flagged, so the gate holds for the whole meal rather
	#                     than only for the first round
	#
	# A settled bill is neither, so the next round opens an order of its own — the money
	# for the last one is already posted and its lines are on an invoice.
	target, target_pending = _guest_round_target(order, table)
	if target:
		# Under `Menu + Ordering` nothing is gated at all, so a round fires like the order
		# it is joining. Under Staff Approval a round onto a *live* bill is the case the
		# flag exists for; a round onto a draft needs no flag, because the whole order is
		# already waiting.
		awaiting = approval and not target_pending
		doc, duplicate = _append_round(target, lines, idempotency_key, notes=notes, awaiting=awaiting)
		_publish_guest_order_pending(
			outlet,
			doc.name,
			table,
			pending=awaiting or target_pending,
		)
		return {
			"status": "success",
			"order_id": doc.name,
			"duplicate": duplicate,
			"pending_approval": bool(awaiting or target_pending),
			"grand_total": flt(doc.grand_total),
			"table_number": table.table_number,
		}

	doc = frappe.new_doc("RMS Order")
	doc.update(
		{
			"outlet": outlet.name,
			"order_type": "Dine-In",
			"dining_table": table.name,
			"shift_session": shift,
			"customer": outlet.default_customer,
			"idempotency_key": idempotency_key,
			"order_source": "QR",
		}
	)

	for idx, line in enumerate(lines, start=1):
		doc.append(
			"items",
			{
				"item_code": line["item_code"],
				"qty": line["qty"],
				"rate": line["rate"],
				"course": line["course"],
				"special_instructions": line["special_instructions"],
			},
		)
		for mod in line["modifiers"]:
			doc.append("item_modifiers", {"item_row_idx": idx, **mod})

	if notes:
		doc.guest_notes = str(notes)[:280]

	doc.flags.ignore_permissions = True
	doc.insert(ignore_permissions=True)

	if not approval:
		doc.submit()

	_publish_guest_order_pending(outlet, doc.name, table, pending=approval)

	return {
		"status": "success",
		"order_id": doc.name,
		"duplicate": False,
		"pending_approval": approval,
		"grand_total": flt(doc.grand_total),
		"table_number": table.table_number,
	}


def _publish_guest_order_pending(outlet, order, table, pending):
	frappe.publish_realtime(  # nosemgrep - site-wide on purpose; each screen refetches its own outlet
		event="rms_guest_order_pending",
		message={
			"outlet": outlet.name,
			"order": order,
			"table": table.name,
			"table_number": table.table_number,
			"pending": bool(pending),
		},
		after_commit=True,
	)


# QR ordering is guest-facing by design; every entry point validates the table token.
# nosemgrep
@frappe.whitelist(allow_guest=True)
@rate_limit(limit=120, seconds=60)
def get_order_status(token: str, order: str):
	"""Let a guest watch their own order progress, and nobody else's."""
	table, _outlet = _resolve_table(token)

	fields = ["name", "status", "dining_table", "grand_total", "docstatus", "merged_into"]
	doc = frappe.db.get_value("RMS Order", order, fields, as_dict=True)

	# Scoped to the scanned table: a valid token must not become a way to read the
	# whole restaurant's order book by iterating names.
	if not doc or doc.dining_table != table.name:
		raise frappe.PermissionError(_("Order not found."))

	if doc.merged_into:
		# Staff put this round onto the table's existing bill, so that is what the guest
		# should be watching — and the combined total is what they will be asked to pay.
		# Re-scoped to the same table, because following a link must not become a way
		# around the check above.
		target = frappe.db.get_value("RMS Order", doc.merged_into, fields, as_dict=True)
		if target and target.dining_table == table.name:
			doc = target

	items = frappe.get_all(
		"RMS Order Item",
		filters={"parent": doc.name},
		fields=["item_name", "qty", "kds_status"],
		order_by="idx asc",
	)

	# Either the whole order is waiting, or a round the guest added to it is. Both read the
	# same way on a phone — "waiting for staff to confirm" — and the guest has no use for
	# the distinction.
	pending_rows = frappe.db.count("RMS Order Item", {"parent": doc.name, "awaiting_approval": 1})

	return {
		"order_id": doc.name,
		"status": doc.status,
		"awaiting_approval": bool((doc.docstatus == 0 and doc.status == "Draft") or pending_rows),
		"grand_total": flt(doc.grand_total),
		"items": items,
	}
