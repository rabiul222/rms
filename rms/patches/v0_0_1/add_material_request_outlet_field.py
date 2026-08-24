# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

from rms.setup.custom_fields import setup_custom_fields


def execute():
	"""Add `rms_outlet` to Material Request for outlet-scoped reordering (FR-09).

	setup_custom_fields is idempotent, so re-running it simply adds what is missing.
	"""
	setup_custom_fields()
