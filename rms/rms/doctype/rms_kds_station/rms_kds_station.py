# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

import frappe
from frappe import _
from frappe.model.document import Document


class RMSKDSStation(Document):
	def validate(self):
		self.validate_single_fallback()

	def validate_single_fallback(self):
		if not self.is_default:
			return

		existing = frappe.db.exists(
			"RMS KDS Station",
			{"outlet": self.outlet, "is_default": 1, "name": ("!=", self.name)},
		)
		if existing:
			frappe.throw(
				_("{0} is already the fallback station for outlet {1}.").format(existing, self.outlet)
			)

	def on_update(self):
		clear_station_routing_cache(self.outlet)

	def on_trash(self):
		clear_station_routing_cache(self.outlet)


def _routing_cache_key(outlet):
	return f"rms_station_routing::{outlet}"


def clear_station_routing_cache(outlet):
	frappe.cache().delete_value(_routing_cache_key(outlet))


def get_station_routing(outlet):
	"""Return ``{"by_item_group": {item_group: station}, "fallback": station | None}``.

	Cached per outlet because it is consulted once per order line on every submit.
	"""
	cached = frappe.cache().get_value(_routing_cache_key(outlet))
	if cached is not None:
		return cached

	stations = frappe.get_all(
		"RMS KDS Station",
		filters={"outlet": outlet, "is_active": 1},
		fields=["name", "is_default"],
	)

	routing = {"by_item_group": {}, "fallback": None}
	for station in stations:
		if station.is_default:
			routing["fallback"] = station.name

		for group in frappe.get_all(
			"RMS KDS Station Item Group",
			filters={"parent": station.name, "parenttype": "RMS KDS Station"},
			pluck="item_group",
		):
			routing["by_item_group"][group] = station.name

	frappe.cache().set_value(_routing_cache_key(outlet), routing)
	return routing


def resolve_station_for_item(outlet, item_code):
	"""Route an item to a KDS station by its Item Group, walking up the group tree.

	Falls back to the outlet's ``is_default`` station. Returns ``None`` if nothing
	matches, which the caller is expected to treat as a configuration error.
	"""
	routing = get_station_routing(outlet)
	if not routing["by_item_group"] and not routing["fallback"]:
		return None

	item_group = frappe.db.get_value("Item", item_code, "item_group")

	# Walk the Item Group nested set upwards so a station routed at "Food" also
	# catches "Food > Grill > Steaks".
	seen = set()
	while item_group and item_group not in seen:
		if item_group in routing["by_item_group"]:
			return routing["by_item_group"][item_group]

		seen.add(item_group)
		item_group = frappe.db.get_value("Item Group", item_group, "parent_item_group")

	return routing["fallback"]
