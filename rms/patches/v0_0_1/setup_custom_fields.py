# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

from rms.setup.custom_fields import setup_custom_fields


def execute():
	"""Add the RMS link fields to Sales Invoice and Stock Entry.

	Runs post_model_sync because the linked RMS DocTypes must exist first.
	"""
	setup_custom_fields()
