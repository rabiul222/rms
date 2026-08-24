# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

import frappe
from frappe import _
from frappe.model.document import Document
from frappe.utils import cint, flt, now_datetime

from rms.api.printing import queue_ticket_print
from rms.rms.doctype.rms_kds_station.rms_kds_station import resolve_station_for_item

#: Items tagged with this course are parked and never fired to the kitchen until the
#: server explicitly re-courses them. Mirrors Odoo's "hold" behaviour.
HELD_COURSE = "Held"


class RMSOrder(Document):
	# ------------------------------------------------------------- lifecycle ---

	def validate(self):
		self.set_defaults()
		self.validate_table()
		self.calculate_modifiers()
		self.calculate_items()
		self.calculate_totals()
		self.set_status()

	def before_submit(self):
		self.validate_open_shift()

	def before_update_after_submit(self):
		"""The counterpart to `validate` once the order is submitted.

		Frappe does not run `validate` on an update-after-submit — `run_before_save_methods`
		dispatches here instead. Without this, editing a submitted order through the
		`allow_on_submit` fields (which is how a bill split moves lines out) would persist new
		item rows against stale totals, and the order would invoice for the wrong amount.

		`set_status` is deliberately not called: settlement drives status explicitly, and
		re-deriving it here would flip a `Paid` order back to `Billed` on any later edit.
		"""
		self.validate_lines_not_invoiced()
		self.calculate_modifiers()
		self.calculate_items()
		self.calculate_totals()

	def validate_lines_not_invoiced(self):
		"""Money-bearing lines are frozen once the order has an invoice.

		`items` is `allow_on_submit` so a split can move lines out of a submitted order, which
		also means the Desk form will let anyone with write permission edit them. The API
		entry points guard themselves, but this is the backstop that catches the form.

		It compares against the stored rows rather than simply testing ``self.sales_invoice``,
		because `settle_order` sets that field and *then* calls ``save()`` — a blanket test
		would reject every settlement.
		"""
		if not self.sales_invoice:
			return

		stored = frappe.get_all(
			"RMS Order Item",
			filters={"parent": self.name, "parenttype": self.doctype},
			fields=["name", "qty", "is_voided", "split_to_order"],
		)
		before = {r.name: (flt(r.qty), cint(r.is_voided), r.split_to_order) for r in stored}
		after = {row.name: (flt(row.qty), cint(row.is_voided), row.split_to_order) for row in self.items}

		if before != after:
			frappe.throw(
				_("Order {0} is already invoiced by {1}; its lines can no longer be changed.").format(
					self.name, self.sales_invoice
				)
			)

	def on_submit(self):
		self.occupy_table()
		self.fire_kitchen_tickets()

	def on_update_after_submit(self):
		"""Send the kitchen whatever has been added since it last heard from us.

		A table orders drinks and then mains twenty minutes later, so firing has to happen
		on more than the first submit. `fire_kitchen_tickets` was always written for this —
		it skips rows that are already fired, voided, split out or held — but until now
		nothing called it a second time, which made `items` being `allow_on_submit` a trap:
		a line added to a submitted order recalculated the total and never reached the pass,
		so the guest was billed for food nobody cooked.

		This runs *after* the child rows are written (`run_post_save_methods`), which is
		required — the method does `item.db_set(...)` and needs persisted row names.

		It is a no-op on every other save of a submitted order. Settlement and the parent
		side of a bill split only ever touch rows that are already fired or flagged, so the
		grouping comes out empty and no ticket is raised. The ticket-count assertions in
		`test_rms_split.py` are what hold that true.

		Same mechanism as Odoo, which diffs an order against `last_order_preparation_change`
		and sends the kitchen only what changed. `is_fired` is our per-row equivalent.
		"""
		self.fire_kitchen_tickets()

	def on_cancel(self):
		self.ignore_linked_doctypes = ("RMS KDS Ticket",)
		self.cancel_kitchen_tickets()
		self.release_table()

		# `db_set`, not `self.status = ...`. Cancelling runs `before_cancel` → `db_update` →
		# `on_cancel`, and `validate` (where `set_status` lives) is skipped entirely, so a
		# plain assignment here lands after the row has already been written and is lost.
		# The order then sits at `docstatus = 2` with `status = "In Progress"`, and every
		# screen that filters on status — the orders board, the live-order count, the
		# reports — keeps counting a cancelled order as live.
		self.db_set("status", "Cancelled", update_modified=False)

	# -------------------------------------------------------------- defaults ---

	def set_defaults(self):
		if not self.order_time:
			self.order_time = now_datetime()

		if not self.server:
			self.server = frappe.session.user

		if not self.customer:
			self.customer = frappe.db.get_value("RMS Restaurant Outlet", self.outlet, "default_customer")

	def validate_table(self):
		if self.order_type != "Dine-In":
			# A takeaway/counter/delivery order must not hold a table hostage.
			self.dining_table = None
			return

		if not self.dining_table:
			frappe.throw(_("Table is required for a Dine-In order."))

		table_outlet = frappe.db.get_value("RMS Dining Table", self.dining_table, "outlet")
		if table_outlet != self.outlet:
			frappe.throw(
				_("Table {0} belongs to outlet {1}, not {2}.").format(
					self.dining_table, table_outlet, self.outlet
				)
			)

	def validate_open_shift(self):
		if not self.shift_session:
			frappe.throw(_("An open POS Shift Session is required to submit an order."))

		status = frappe.db.get_value("RMS POS Shift Session", self.shift_session, "status")
		if status != "Open":
			frappe.throw(_("Shift Session {0} is {1}, not Open.").format(self.shift_session, status))

	# ------------------------------------------------------------ arithmetic ---

	def calculate_modifiers(self):
		"""Price each modifier row and attach it to its parent item row.

		Frappe has no nested child tables, so modifiers sit flat on the order and are
		joined back to their item by ``item_row_idx``. Idx is the authoritative key
		because child-row ``name`` values do not exist yet on a first save;
		``order_item_row`` is kept as a readable denormalisation once names exist.
		"""
		items_by_idx = {item.idx: item for item in self.items}

		for mod in self.item_modifiers:
			parent = items_by_idx.get(cint(mod.item_row_idx))
			if not parent:
				frappe.throw(
					_("Modifier row {0} points at item row {1}, which does not exist.").format(
						mod.idx, mod.item_row_idx
					)
				)

			mod.order_item_row = parent.name
			mod.amount = flt(mod.qty) * flt(mod.rate)

	def calculate_items(self):
		modifier_totals = {}
		for mod in self.item_modifiers:
			key = cint(mod.item_row_idx)
			modifier_totals[key] = modifier_totals.get(key, 0.0) + flt(mod.amount)

		for item in self.items:
			if not flt(item.rate):
				item.rate = self.get_item_rate(item.item_code)

			item.amount = flt(item.qty) * flt(item.rate)
			item.modifier_amount = flt(modifier_totals.get(item.idx, 0.0))
			# A row whose whole quantity moved to a split sibling is kept for the audit trail
			# and for the KDS tickets pointing at it, but the sibling bills it now.
			item.net_amount = (
				0.0 if (item.is_voided or item.split_to_order) else item.amount + item.modifier_amount
			)

	def get_item_rate(self, item_code):
		"""Price from the outlet's selling price list, falling back to standard rate."""
		price_list = frappe.db.get_value("RMS Restaurant Outlet", self.outlet, "selling_price_list")

		if price_list:
			rate = frappe.db.get_value(
				"Item Price",
				{"item_code": item_code, "price_list": price_list, "selling": 1},
				"price_list_rate",
			)
			if rate:
				return flt(rate)

		return flt(frappe.db.get_value("Item", item_code, "standard_rate"))

	def calculate_totals(self):
		self.total_qty = sum(flt(i.qty) for i in self.items if not i.is_voided and not i.split_to_order)
		self.net_total = sum(flt(i.net_amount) for i in self.items)

		self.service_charge_amount = self.get_service_charge()
		self.tax_amount = self.get_tax_amount()

		self.grand_total = (
			flt(self.net_total)
			+ flt(self.service_charge_amount)
			+ flt(self.tax_amount)
			- flt(self.discount_amount)
		)

		self.paid_amount = sum(flt(p.amount) for p in self.payments)

		# A tip is collected with the payment but is not revenue, so it sits outside
		# grand_total and is settled against the tendered amount separately.
		balance = flt(self.paid_amount) - self.get_total_payable()
		self.change_amount = balance if balance > 0 else 0.0
		self.outstanding_amount = -balance if balance < 0 else 0.0

	def get_total_payable(self):
		"""What the guest actually hands over: revenue plus gratuity, less redeemed points.

		Redeemed loyalty points are a tender, not a discount — ERPNext posts them against
		the receivable rather than reducing revenue, so ``grand_total`` is untouched and
		only the cash owed goes down.
		"""
		return flt(self.grand_total) + flt(self.tip_amount) - flt(self.loyalty_amount)

	def get_service_charge(self):
		outlet = frappe.get_cached_doc("RMS Restaurant Outlet", self.outlet)
		if not outlet.apply_service_charge:
			return 0.0

		return flt(self.net_total) * flt(outlet.service_charge_percentage) / 100.0

	def get_tax_amount(self):
		"""Approximate tax so the cashier sees a payable total.

		Only "On Net Total" percentage rows and "Actual" rows of the outlet's Sales
		Taxes and Charges Template are handled here. The submitted Sales Invoice
		re-runs ERPNext's real tax engine and remains the authority.
		"""
		template = frappe.db.get_value("RMS Restaurant Outlet", self.outlet, "taxes_and_charges")
		if not template:
			return 0.0

		taxable = flt(self.net_total) + flt(self.service_charge_amount)
		rows = frappe.get_all(
			"Sales Taxes and Charges",
			filters={"parent": template, "parenttype": "Sales Taxes and Charges Template"},
			fields=["charge_type", "rate", "tax_amount"],
			order_by="idx asc",
		)

		total = 0.0
		for row in rows:
			if row.charge_type == "On Net Total":
				total += taxable * flt(row.rate) / 100.0
			elif row.charge_type == "Actual":
				total += flt(row.tax_amount)

		return total

	def set_status(self):
		if self.docstatus == 2:
			self.status = "Cancelled"
		elif self.docstatus == 0:
			# A guest's scanned order that staff merged onto the table's bill, or turned down,
			# is resolved — it is still a draft on disk but it is no longer waiting for anyone.
			# `accept_guest_order` and `reject_guest_order` write those two statuses with
			# `db_set` for the same reason `on_cancel` does, and re-deriving "Draft" on any
			# later save would put a settled question back on the Active Orders board.
			if self.status not in ("Merged", "Cancelled"):
				self.status = "Draft"
		elif self.sales_invoice:
			self.status = "Paid"
		elif flt(self.grand_total) > 0 and flt(self.paid_amount) >= flt(self.grand_total):
			self.status = "Billed"
		elif not self.status or self.status == "Draft":
			self.status = "In Progress"

	# ----------------------------------------------------------- table state ---

	def occupy_table(self):
		if not self.dining_table:
			return

		# A split sibling shares the table with the order it came from, but must not take
		# ownership of it: `current_active_order` is a single Link, so the sibling would
		# orphan the original and the floor plan would stop offering to open it.
		if self.split_from:
			return

		frappe.db.set_value(
			"RMS Dining Table",
			self.dining_table,
			{
				"status": "Occupied",
				"current_active_order": self.name,
				"occupied_since": self.order_time,
				"current_server": self.server,
			},
		)

	def release_table(self):
		if not self.dining_table:
			return

		# Only release if this order still owns the table; a transfer may have moved on.
		current = frappe.db.get_value("RMS Dining Table", self.dining_table, "current_active_order")
		if current != self.name:
			return

		frappe.db.set_value(
			"RMS Dining Table",
			self.dining_table,
			{
				"status": "Dirty",
				"current_active_order": None,
				"occupied_since": None,
				"current_server": None,
			},
		)

	# --------------------------------------------------------------- kitchen ---

	def fire_kitchen_tickets(self):
		"""Group unfired, non-held, non-voided items by station+course into tickets."""
		groups = {}

		for item in self.items:
			if item.is_voided or item.is_fired or item.course == HELD_COURSE:
				continue

			# A round a guest added to a bill that was already accepted. It is on the order
			# and priced, but no human has agreed to cook it yet — `accept_guest_order`
			# clears the flag and the next save fires it, through this same delta.
			#
			# Skipped here rather than by not appending the row at all, because the guest has
			# to be able to see what they asked for, and staff have to be able to read it
			# before deciding. A pending line that lived outside the order would be visible
			# to neither.
			if item.awaiting_approval:
				continue

			# Moved to a split sibling, which fires it instead — otherwise a line split
			# before it reached the kitchen would be cooked twice.
			if item.split_to_order:
				continue

			station = resolve_station_for_item(self.outlet, item.item_code)
			if not station:
				frappe.throw(
					_(
						"No KDS Station routes item {0}. Add its Item Group to a station, "
						"or mark one station for this outlet as the fallback."
					).format(item.item_code)
				)

			groups.setdefault((station, item.course), []).append(item)

		fired_at = now_datetime()
		for (station, course), items in groups.items():
			ticket = frappe.new_doc("RMS KDS Ticket")
			ticket.update(
				{
					"order": self.name,
					"station": station,
					"outlet": self.outlet,
					"order_type": self.order_type,
					"dining_table": self.dining_table,
					"course": course,
					"status": "Queued",
					"fired_at": fired_at,
				}
			)

			for item in items:
				ticket.append(
					"items",
					{
						"item_code": item.item_code,
						"item_name": item.item_name,
						"qty": item.qty,
						"course": item.course,
						"status": "Queued",
						"order_item_row": item.name,
						"special_instructions": item.special_instructions,
						"modifier_summary": self.get_modifier_summary(item.idx),
					},
				)

			ticket.insert(ignore_permissions=True)

			# A station with a thermal printer gets paper automatically; one running on a
			# KDS screen alone gets nothing. Queued, never inline — see queue_ticket_print.
			queue_ticket_print(ticket.name, self.outlet, station)

			for item in items:
				item.db_set("is_fired", 1, update_modified=False)
				item.db_set("fired_at", fired_at, update_modified=False)
				item.db_set("kds_station", station, update_modified=False)

		if groups:
			frappe.publish_realtime(  # nosemgrep - site-wide on purpose; each screen refetches its own outlet
				event="rms_kds_new_order",
				message={
					"order": self.name,
					"outlet": self.outlet,
					"table": self.dining_table,
					"stations": sorted({station for station, _course in groups}),
				},
				after_commit=True,
			)

	def get_modifier_summary(self, item_idx):
		parts = [
			f"{flt(m.qty):g} x {m.modifier_name or m.modifier_item}"
			for m in self.item_modifiers
			if cint(m.item_row_idx) == cint(item_idx)
		]
		return ", ".join(parts)

	def cancel_kitchen_tickets(self):
		for name in frappe.get_all("RMS KDS Ticket", filters={"order": self.name}, pluck="name"):
			frappe.delete_doc("RMS KDS Ticket", name, ignore_permissions=True, force=True)
