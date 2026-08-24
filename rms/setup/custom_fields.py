# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Custom fields RMS adds to core ERPNext DocTypes."""

import frappe
from frappe.custom.doctype.custom_field.custom_field import create_custom_fields

RMS_CUSTOM_FIELDS = {
	"Sales Invoice": [
		{
			"fieldname": "rms_order",
			"label": "RMS Order",
			"fieldtype": "Link",
			"options": "RMS Order",
			"insert_after": "po_no",
			"read_only": 1,
			"no_copy": 1,
			"print_hide": 1,
			"description": "Restaurant order this invoice was posted from.",
		}
	],
	"Stock Entry": [
		{
			"fieldname": "rms_order",
			"label": "RMS Order",
			"fieldtype": "Link",
			"options": "RMS Order",
			"insert_after": "posting_time",
			"read_only": 1,
			"no_copy": 1,
			"print_hide": 1,
			"description": "Restaurant order whose recipes drove this depletion.",
		}
	],
	"Material Request": [
		{
			"fieldname": "rms_outlet",
			"label": "RMS Outlet",
			"fieldtype": "Link",
			"options": "RMS Restaurant Outlet",
			"insert_after": "company",
			"no_copy": 1,
			"print_hide": 1,
			"description": "Outlet this request replenishes. Set by RMS reordering.",
		}
	],
}


def setup_custom_fields():
	create_custom_fields(RMS_CUSTOM_FIELDS, ignore_validate=True)


def remove_custom_fields():
	for doctype, fields in RMS_CUSTOM_FIELDS.items():
		for field in fields:
			name = f"{doctype}-{field['fieldname']}"
			if frappe.db.exists("Custom Field", name):
				frappe.delete_doc("Custom Field", name, ignore_missing=True)
