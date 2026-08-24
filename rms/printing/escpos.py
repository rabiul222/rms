# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""ESC/POS command construction — FR-19-001, FR-19-002.

Deliberately free of Frappe imports. Building the byte stream is pure string handling and
the interesting failure modes (a receipt one character too wide, a drawer pulse the printer
ignores, money misaligned by a rounding change) are all visible in the bytes. Keeping this
module importable on its own is what makes them cheap to assert.

**Why raw bytes rather than Frappe's print stack.** ``frappe.utils.print_format.print_by_server``
renders a *PDF* and hands it to CUPS: it needs ``pycups``, it is slow on a thermal head, and
a PDF cannot pulse a cash drawer. Frappe's ``raw_printing`` / ``raw_commands`` fields target
QZ Tray, a licensed browser plugin that has to be installed on every terminal. A network
thermal printer accepts ESC/POS directly on TCP 9100, which needs nothing but the standard
library — see :mod:`rms.api.printing` for the transport.

Reference: Epson ESC/POS Command Reference. Only the subset every cheap 58/80mm clone
implements is used here; anything exotic degrades to plain text.
"""

ESC = b"\x1b"
GS = b"\x1d"

#: Reset to power-on defaults. Sent first on every job so a previous job that died
#: mid-format (bold left on, double-height left on) cannot corrupt this one.
INIT = ESC + b"@"

#: Feed and partial cut. Partial leaves a small tab so the receipt does not fall on the
#: floor, which is what every restaurant actually wants.
CUT = GS + b"V" + b"\x42" + b"\x00"

ALIGN_LEFT = ESC + b"a" + b"\x00"
ALIGN_CENTER = ESC + b"a" + b"\x01"
ALIGN_RIGHT = ESC + b"a" + b"\x02"

BOLD_ON = ESC + b"E" + b"\x01"
BOLD_OFF = ESC + b"E" + b"\x00"

#: GS ! n — the low nibble is height, the high nibble width.
SIZE_NORMAL = GS + b"!" + b"\x00"
SIZE_DOUBLE_HEIGHT = GS + b"!" + b"\x01"
SIZE_DOUBLE = GS + b"!" + b"\x11"

#: Codepage 0 is PC437; 16 is WPC1252, which covers the Latin-1 range most receipts need.
CODEPAGE_WPC1252 = ESC + b"t" + b"\x10"

#: Python codec → the page number ``ESC t n`` selects on the head, from the Epson table.
#:
#: **Both halves have to agree or the receipt is mojibake.** The bytes are produced by the
#: Python codec and interpreted by whichever page the printer was last told to use, so
#: encoding as cp858 while the head is still on WPC1252 prints the wrong glyph for every
#: byte above 0x7F — and looks perfectly fine in every test that decodes with the same
#: codec it encoded with. Keys are normalised by :func:`_normalise`.
CODEPAGES = {
	"cp437": 0,
	"cp850": 2,
	"cp860": 3,
	"cp863": 4,
	"cp865": 5,
	"cp857": 13,
	"cp1252": 16,
	"cp866": 17,
	"cp852": 18,
	"cp858": 19,
	"cp862": 36,
	"cp864": 37,
	"iso88592": 39,
	"iso885915": 40,
	"cp1250": 45,
	"cp1251": 46,
	"cp1253": 47,
	"cp1254": 48,
	"cp1255": 49,
	"cp1256": 50,
	"cp1257": 51,
	"cp1258": 52,
}

#: What to print when the head has no glyph for a character.
#:
#: Applied **only** where the configured codepage cannot encode the character, and only as
#: a last resort before ``?``. The taka sign is the one that matters here: no ESC/POS code
#: page carries U+09F3, so ``fmt_money(1234.5, currency="BDT")`` — which Frappe renders as
#: ``৳ 1,234.50`` — reached the head as ``? 1,234.50`` on every line of every receipt.
#:
#: Substitution happens **before** the column arithmetic in :class:`Receipt`, never at
#: encode time: ``Tk`` is one character wider than ``৳``, and a right-aligned total that
#: grew after the padding was computed wraps onto the next line.
SUBSTITUTIONS = {
	"৳": "Tk",
	"৲": "Tk",
	"₹": "Rs",
	"₨": "Rs",
	"﷼": "SAR",
	"₦": "N",
	"₱": "P",
	"₩": "W",
	"₫": "d",
	"₭": "K",
	"₮": "T",
	"₸": "T",
	"₺": "TL",
	"₴": "UAH",
	"₽": "RUB",
	"₾": "GEL",
	"₡": "C",
	"₲": "Gs",
	"₪": "NIS",
	"฿": "THB",
	"₼": "AZN",
	"€": "EUR",
	"£": "GBP",
	"¥": "JPY",
	"—": "-",
	"–": "-",  # noqa: RUF001
	"…": "...",
	"“": '"',
	"”": '"',
	"‘": "'",  # noqa: RUF001
	"’": "'",  # noqa: RUF001
	"•": "*",
	"×": "x",  # noqa: RUF001
}


def _normalise(codepage):
	return str(codepage or "").lower().replace("-", "").replace("_", "")


def has_codepage(codepage):
	"""Whether the head can be *told* to use this codec. See :data:`CODEPAGES`."""
	return _normalise(codepage) in CODEPAGES


def codepage_command(codepage):
	"""``ESC t n`` for this codec, falling back to WPC1252.

	Falling back rather than raising is deliberate, and is safe only because
	``RMS Printer`` rejects an unmappable codepage at save time: by the time anything
	prints, the value has already been checked. A receipt is not worth losing to a
	configuration error that should have been caught in Setup.
	"""
	return ESC + b"t" + bytes([CODEPAGES.get(_normalise(codepage), 16)])


def substitute(text, codepage="cp1252"):
	"""Replace what this codepage cannot carry with something a guest can still read.

	Whole-string fast path first: the overwhelmingly common case is text that encodes
	cleanly, and that must not pay for the character-by-character walk.
	"""
	text = str(text)
	try:
		text.encode(codepage)
		return text
	except LookupError:
		# Not a codec at all. RMS Printer rejects those at save; nothing here is worth
		# raising over, and the per-character loop below would only raise it again.
		return text
	except UnicodeEncodeError:
		pass

	out = []
	for char in text:
		try:
			char.encode(codepage)
		except UnicodeEncodeError:
			char = SUBSTITUTIONS.get(char, char)
		out.append(char)
	return "".join(out)


def kick_drawer(pin=0, on_ms=50, off_ms=250):
	"""ESC p m t1 t2 — pulse a cash drawer wired to the printer's RJ11 port.

	The drawer has no intelligence of its own: the printer closes a circuit for ``on_ms``.
	Most tills are on pin 2 (``pin=0``); a few use pin 5 (``pin=1``).

	Durations are sent in 2ms units and clamped to a single byte. A pulse that is too short
	will not throw the solenoid and the drawer stays shut, so the default is generous.
	"""
	if pin not in (0, 1):
		raise ValueError("drawer pin must be 0 (pin 2) or 1 (pin 5)")

	t1 = max(1, min(255, int(on_ms / 2)))
	t2 = max(1, min(255, int(off_ms / 2)))
	return ESC + b"p" + bytes([pin, t1, t2])


def encode(text, codepage="cp1252"):
	"""Encode for the print head, replacing anything it cannot render.

	Never raises. A guest named in a script the printer has no glyph for must still get a
	receipt with the right total — losing the sale to a UnicodeEncodeError is not a trade
	worth making.
	"""
	return str(text).encode(codepage, errors="replace")


class Receipt:
	"""Accumulates an ESC/POS job for a fixed-width thermal head.

	``width`` is characters per line: 48 for 80mm at Font A, 32 for 58mm. Some 80mm heads
	are 42 — ``test_printer`` prints an over-long ruler so an operator can measure rather
	than guess.
	"""

	def __init__(self, width=48, codepage="cp1252"):
		self.width = int(width)
		self.codepage = codepage
		self._parts = [INIT, codepage_command(codepage)]

	# ------------------------------------------------------------- primitives ---

	def raw(self, data):
		self._parts.append(data)
		return self

	def clean(self, value):
		"""Text as it will actually print, so callers can measure it before laying it out."""
		return substitute(value, self.codepage)

	def text(self, value=""):
		self._parts.append(encode(f"{self.clean(value)}\n", self.codepage))
		return self

	def center(self, value, bold=False, double=False):
		self.raw(ALIGN_CENTER)
		if double:
			self.raw(SIZE_DOUBLE)
		if bold:
			self.raw(BOLD_ON)
		self.text(value)
		if bold:
			self.raw(BOLD_OFF)
		if double:
			self.raw(SIZE_NORMAL)
		return self.raw(ALIGN_LEFT)

	def rule(self, char="-"):
		return self.text(char * self.width)

	def feed(self, lines=1):
		self._parts.append(b"\n" * int(lines))
		return self

	# ---------------------------------------------------------------- layout ---

	def columns(self, left, right, bold=False):
		"""One line with ``left`` flush left and ``right`` flush right.

		The right column wins when the two collide: it carries the money, and a total
		silently truncated is far worse than a truncated item name.

		Both sides are substituted *before* the padding is computed — see
		:data:`SUBSTITUTIONS` for why doing it later pushes the total off the line.
		"""
		right = self.clean(right)
		left = self.clean(left)

		room = self.width - len(right) - 1
		if room < 1:
			# Pathological: the amount alone fills the line. Print it and move on.
			return self.text(right[: self.width])

		if len(left) > room:
			# Sized against the substituted marker: on a code page without U+2026 the
			# ellipsis becomes three characters and a fixed -1 would overrun the line.
			marker = self.clean("…")
			left = left[: max(0, room - len(marker))] + marker

		line = f"{left}{' ' * (self.width - len(left) - len(right))}{right}"
		if bold:
			self.raw(BOLD_ON)
		self.text(line)
		if bold:
			self.raw(BOLD_OFF)
		return self

	def wrapped(self, value, indent=0):
		"""Word-wrap to the head's width, so a long modifier note is not lost."""
		pad = " " * indent
		room = max(1, self.width - indent)
		words = self.clean(value).split()

		line = ""
		for word in words:
			candidate = f"{line} {word}".strip()
			if len(candidate) > room and line:
				self.text(pad + line)
				line = word
			else:
				line = candidate
		if line:
			self.text(pad + line)
		return self

	# ------------------------------------------------------------------ close ---

	def cut(self, feed_lines=4):
		"""Feed clear of the tear bar before cutting, or the last lines stay inside."""
		return self.feed(feed_lines).raw(CUT)

	def open_drawer(self, pin=0):
		return self.raw(kick_drawer(pin))

	def bytes(self):
		return b"".join(self._parts)
