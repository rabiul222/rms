# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

from rms.setup.roles import create_rms_roles


def execute():
	"""Create RMS roles before DocTypes are synced.

	Registered under [pre_model_sync] because every RMS DocType carries permission
	rows for these roles; syncing the DocTypes first would create DocPerms pointing
	at non-existent Role records.
	"""
	create_rms_roles()
