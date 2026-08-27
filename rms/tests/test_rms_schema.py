# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Schema- and dependency-level guards on the RMS app.

These exist because of a defect that no unit test could see: ``RMS Order`` had a Link
field literally named ``table``. Every controller test passed, because controllers only
ever touch ``doc.table`` in Python. The break happened one layer lower, in the query
builder — so it only surfaced when a *list view* asked for the link's title.

The tests below assert such properties directly rather than re-testing any one screen.
:class:`TestRMSDependencies` does the same for the app boundary: RMS depends on Frappe and
ERPNext only, never on ``hrms`` or the standalone ``crm`` app, so it installs on a stock
ERPNext bench.
"""

import ast
import pathlib
import re

import frappe
import frappe.model
from frappe.tests.utils import FrappeTestCase

#: The only Frappe-ecosystem apps RMS may reference. Anything else must be optional at
#: runtime, never imported at module scope and never the target of a Link field.
ALLOWED_APPS = {"frappe", "erpnext", "rms"}

#: Apps whose functionality is deliberately out of scope. A site that wants attendance,
#: payroll or a sales pipeline installs these alongside RMS; RMS does not reimplement or
#: require them.
FORBIDDEN_APPS = {"hrms", "crm", "helpdesk", "insights", "lms", "payments"}

#: The same anchored pattern the framework uses to spot ``tabDocType.field`` notation
#: (``frappe/database/query.py``). It is why a fieldname may not begin with "tab":
#: ``table.table_number`` parses as child table "le", and Frappe emits
#: ``LEFT JOIN `table``` against a table that has never existed.
CHILD_TABLE_FIELD_PATTERN = re.compile(r'^[`"]?tab([\w\s]+)[`"]?\.([`"]?)(\w+)\2$')


def rms_doctypes():
	return frappe.get_all("DocType", filters={"module": "RMS"}, pluck="name")


class TestRMSSchema(FrappeTestCase):
	def test_no_traversable_fieldname_starts_with_tab(self):
		"""A fieldname beginning with "tab" is unreachable through a link or child join.

		Only fields that can appear *before* the dot matter — Link and child tables.
		A plain Data field such as ``RMS Dining Table.table_number`` is never a prefix,
		so it is safe despite the name, and is deliberately not flagged here.
		"""
		traversable = {"Link", *frappe.model.table_fields}
		offenders = []

		for doctype in rms_doctypes():
			for field in frappe.get_meta(doctype).fields:
				if field.fieldtype not in traversable:
					continue
				if field.fieldname and field.fieldname.startswith("tab"):
					offenders.append(f"{doctype}.{field.fieldname} ({field.fieldtype})")

		self.assertEqual(
			offenders,
			[],
			"Fieldnames starting with 'tab' break list views and any get_all that "
			"reaches through the field. Rename them (e.g. table -> dining_table).",
		)

	def test_the_pattern_that_caused_the_bug_still_behaves_as_assumed(self):
		"""Pin the framework behaviour this rule is derived from.

		If a future Frappe release anchors or escapes this differently, this test fails
		and the rule above can be relaxed deliberately rather than by accident.
		"""
		self.assertTrue(CHILD_TABLE_FIELD_PATTERN.match("table.table_number"))
		self.assertEqual(CHILD_TABLE_FIELD_PATTERN.match("table.table_number").group(1), "le")
		self.assertIsNone(CHILD_TABLE_FIELD_PATTERN.match("dining_table.table_number"))

	def test_link_fields_are_traversable(self):
		"""Fetch ``<link_field>.name`` on every Link field of every RMS DocType.

		This is the query the list view runs to render a link's title, and the exact
		thing that used to 404. Executing it is the only way to catch a fieldname that
		the query builder cannot parse.
		"""
		failures = []

		for doctype in rms_doctypes():
			meta = frappe.get_meta(doctype)
			if meta.istable:
				continue

			for field in meta.fields:
				if field.fieldtype != "Link" or not field.options:
					continue
				if not frappe.db.table_exists(field.options):
					continue

				try:
					frappe.get_all(doctype, fields=["name", f"{field.fieldname}.name"], limit=1)
				except Exception as exc:
					failures.append(f"{doctype}.{field.fieldname} -> {type(exc).__name__}: {exc}")

		self.assertEqual(failures, [])


class TestRMSDependencies(FrappeTestCase):
	"""RMS depends on Frappe and ERPNext only — not on hrms, not on the crm app.

	The rule is deliberate rather than incidental: anything hrms provides (attendance,
	payroll, leave) is out of scope for a restaurant app, and a site that wants it installs
	hrms alongside. Enforced here so a later change cannot quietly add a dependency that
	only fails on somebody else's bench, long after it is cheap to undo.
	"""

	def test_hooks_declare_the_dependency(self):
		required = frappe.get_hooks("required_apps", app_name="rms") or []
		self.assertTrue(required, "rms/hooks.py must declare required_apps")

		names = {r.split("/")[-1] for r in required}
		self.assertIn("erpnext", names)
		self.assertFalse(names & FORBIDDEN_APPS, f"forbidden app in required_apps: {names}")

	def test_no_module_imports_a_forbidden_app(self):
		"""Parse every RMS module rather than grepping, so aliases and `from x import y`
		are both caught and comments and strings are not false positives."""
		root = pathlib.Path(frappe.get_app_path("rms"))
		offenders = []

		for path in root.rglob("*.py"):
			try:
				tree = ast.parse(path.read_text(), filename=str(path))
			except SyntaxError:  # pragma: no cover - a broken file fails elsewhere
				continue

			for node in ast.walk(tree):
				if isinstance(node, ast.Import):
					roots = [alias.name.split(".")[0] for alias in node.names]
				elif isinstance(node, ast.ImportFrom):
					# level > 0 is a relative import, always within rms.
					roots = [node.module.split(".")[0]] if node.module and not node.level else []
				else:
					continue

				for name in roots:
					if name in FORBIDDEN_APPS:
						rel = path.relative_to(root.parent)
						offenders.append(f"{rel}:{node.lineno} imports {name}")

		self.assertEqual(offenders, [])

	def test_every_linked_doctype_is_owned_by_an_allowed_app(self):
		"""A Link to an hrms DocType would install fine here and explode on a stock bench."""
		offenders = []

		for doctype in rms_doctypes():
			for field in frappe.get_meta(doctype).fields:
				target = field.options
				if field.fieldtype not in ("Link", *frappe.model.table_fields) or not target:
					continue
				if not frappe.db.exists("DocType", target):
					continue

				module = frappe.db.get_value("DocType", target, "module")
				app = frappe.db.get_value("Module Def", module, "app_name")
				if app and app not in ALLOWED_APPS:
					offenders.append(f"{doctype}.{field.fieldname} -> {target} (app: {app})")

		self.assertEqual(offenders, [])
