# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

from rms.setup.custom_fields import remove_custom_fields, setup_custom_fields
from rms.setup.roles import create_rms_roles


def after_install():
	"""Run on `bench install-app rms`.

	Patches are marked as already-applied on a fresh install, so the patches do not
	run there; this is the fresh-install path for the same work.
	"""
	create_rms_roles()
	setup_custom_fields()


def before_uninstall():
	remove_custom_fields()
