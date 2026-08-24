# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Printable QR cards for dining tables — completes FR-12.

Stage 17 stored a ``qr_token`` per table and served an ordering page for it, but produced
no code anyone could put on a table. Without this module the feature cannot actually reach
a restaurant, so it is finishing work rather than an enhancement.

``pyqrcode`` is used because it is already a declared dependency of Frappe itself
(``Required-by: frappe``), so this adds nothing to the install. It emits SVG, which matters
more than it sounds: a QR card is printed once and then scanned by hundreds of phones in
poor light at odd angles, and a raster image scaled to a card size is exactly how you get
codes that will not read.
"""

import io
from urllib.parse import quote

import frappe
from frappe import _

#: Error-correction level. "M" recovers ~15% of the symbol, which is the usual
#: recommendation for print: enough to survive a smear, a scuff or a thumb over one corner
#: without inflating the module count so much that the code stops scanning at table
#: distance.
ERROR_CORRECTION = "M"

#: Blank margin, in modules, around the symbol. Below 4 many scanners simply refuse to
#: acquire, and it is a very common cause of "the QR does not work" in the field.
QUIET_ZONE = 4


def ordering_url(token):
	"""The URL a guest lands on. Absolute, because it is printed and scanned offline.

	URL-quoted, not HTML-escaped: this string is the QR payload, and the two encodings
	differ the moment a token stops being plain hex.
	"""
	return f"{frappe.utils.get_url()}/table?t={quote(str(token), safe='')}"


def qr_svg(data, scale=4):
	"""Inline SVG for ``data``, with no width/height so CSS can size the card.

	Returns markup only — no XML declaration and no doctype — so it can be dropped
	straight into a page.
	"""
	import pyqrcode

	buffer = io.BytesIO()
	pyqrcode.create(data, error=ERROR_CORRECTION).svg(
		buffer,
		scale=scale,
		quiet_zone=QUIET_ZONE,
		xmldecl=False,
		svgns=True,
		omithw=True,
	)
	return buffer.getvalue().decode()


def table_qr_svg(table):
	"""QR for one dining table, by name."""
	token = frappe.db.get_value("RMS Dining Table", table, "qr_token")
	if not token:
		frappe.throw(_("Table {0} has no QR token yet. Save it once to mint one.").format(table))

	return qr_svg(ordering_url(token))


def qr_sheet_html(outlet):
	"""A print-ready sheet of one card per active table.

	Rendered as a standalone HTML document rather than a Print Format because the useful
	artefact is *all* the tables at once on cuttable cards — a per-document print format
	would mean opening and printing each table by hand.
	"""
	outlet_name = frappe.db.get_value("RMS Restaurant Outlet", outlet, "outlet_name") or outlet

	tables = frappe.get_all(
		"RMS Dining Table",
		filters={"outlet": outlet, "is_active": 1},
		fields=["name", "table_number", "qr_token", "floor_area"],
		order_by="floor_area asc, table_number asc",
	)
	if not tables:
		frappe.throw(_("Outlet {0} has no active tables.").format(outlet_name))

	cards = []
	for row in tables:
		if not row.qr_token:
			continue

		cards.append(
			f"""
			<div class="card">
				<div class="outlet">{frappe.utils.escape_html(outlet_name)}</div>
				<div class="qr">{qr_svg(ordering_url(row.qr_token))}</div>
				<div class="tno">{_("Table")} {frappe.utils.escape_html(row.table_number)}</div>
				<div class="hint">{_("Scan to see the menu and order")}</div>
			</div>"""
		)

	return f"""<!doctype html>
<html><head>
<meta charset="utf-8">
<title>{frappe.utils.escape_html(outlet_name)} — {_("Table QR Codes")}</title>
<style>
	body {{ font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
		margin: 0; padding: 12mm; background: #fff; color: #000; }}
	h1 {{ font-size: 16pt; margin: 0 0 8mm; }}
	.sheet {{ display: grid; grid-template-columns: repeat(2, 1fr); gap: 8mm; }}
	.card {{ border: 1px dashed #999; border-radius: 3mm; padding: 8mm 6mm;
		text-align: center; break-inside: avoid; page-break-inside: avoid; }}
	.outlet {{ font-size: 11pt; font-weight: 600; margin-bottom: 4mm; }}
	.qr svg {{ width: 55mm; height: 55mm; }}
	.tno {{ font-size: 20pt; font-weight: 700; margin-top: 4mm; }}
	.hint {{ font-size: 9pt; color: #444; margin-top: 1mm; }}
	@media print {{
		body {{ padding: 8mm; }}
		h1 {{ display: none; }}
		.card {{ border-color: #ccc; }}
	}}
	@page {{ margin: 8mm; }}
</style>
</head><body>
<h1>{frappe.utils.escape_html(outlet_name)} — {_("Table QR Codes")}</h1>
<div class="sheet">{"".join(cards)}</div>
<script>window.addEventListener("load", function () {{ window.print(); }});</script>
</body></html>"""
