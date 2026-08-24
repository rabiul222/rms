# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

import frappe
from frappe import _
from frappe.model.document import Document
from frappe.utils import flt


class RMSRecipe(Document):
	def validate(self):
		self.validate_no_self_reference()
		self.calculate_ingredients()
		self.calculate_costing()

	def on_update(self):
		clear_recipe_cache(self.menu_item)

	def on_trash(self):
		clear_recipe_cache(self.menu_item)

	def validate_no_self_reference(self):
		for row in self.ingredients:
			if row.raw_material_item == self.menu_item:
				frappe.throw(
					_("Row {0}: a recipe cannot consume its own menu item {1}.").format(
						row.idx, self.menu_item
					)
				)

	def calculate_ingredients(self):
		for row in self.ingredients:
			if flt(row.wastage_percentage) < 0 or flt(row.wastage_percentage) >= 100:
				frappe.throw(_("Row {0}: Wastage % must be between 0 and 100.").format(row.idx))

			row.effective_qty = flt(row.qty) * (1 + flt(row.wastage_percentage) / 100.0)
			row.valuation_rate = get_ingredient_rate(row.raw_material_item)
			row.amount = flt(row.effective_qty) * flt(row.valuation_rate)

	def calculate_costing(self):
		self.total_cost = sum(flt(row.amount) for row in self.ingredients)
		self.selling_rate = flt(frappe.db.get_value("Item", self.menu_item, "standard_rate"))

		if flt(self.selling_rate):
			self.food_cost_percentage = flt(self.total_cost) / flt(self.selling_rate) * 100.0
			self.gross_margin = flt(self.selling_rate) - flt(self.total_cost)
		else:
			self.food_cost_percentage = 0
			self.gross_margin = 0


def get_ingredient_rate(item_code):
	"""Best available cost for a raw material.

	Valuation rate first (what stock is actually carried at), then last purchase
	rate, then the item's standard buying rate.
	"""
	rates = frappe.db.get_value("Item", item_code, ["valuation_rate", "last_purchase_rate"], as_dict=True)
	if not rates:
		return 0.0

	return flt(rates.valuation_rate) or flt(rates.last_purchase_rate) or 0.0


def _cache_key(menu_item):
	return f"rms_recipe::{menu_item}"


def clear_recipe_cache(menu_item):
	frappe.cache().delete_value(_cache_key(menu_item))


def get_recipe_for_item(menu_item):
	"""Return ``[{raw_material_item, effective_qty, uom}, ...]`` or ``[]``.

	Consulted once per invoice line on every sale, so the resolved ingredient list is
	cached per menu item and invalidated on recipe save.
	"""
	cached = frappe.cache().get_value(_cache_key(menu_item))
	if cached is not None:
		return cached

	name = frappe.db.get_value("RMS Recipe", {"menu_item": menu_item, "is_active": 1}, "name")
	ingredients = []

	if name:
		ingredients = frappe.get_all(
			"RMS Recipe Ingredient",
			filters={"parent": name, "parenttype": "RMS Recipe"},
			fields=["raw_material_item", "effective_qty", "uom"],
			order_by="idx asc",
		)
		ingredients = [dict(row) for row in ingredients]

	frappe.cache().set_value(_cache_key(menu_item), ingredients)
	return ingredients
