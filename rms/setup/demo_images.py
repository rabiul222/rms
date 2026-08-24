# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""Fetch a dish photo per menu item from Wikimedia Commons.

Run this **before** :mod:`rms.setup.demo_data`; the seeder attaches whatever it finds in
the staging directory and silently leaves `Item.image` empty for anything missing.

	python3 -m rms.setup.demo_images            # from apps/rms
	python3 -m rms.setup.demo_images --force    # re-fetch even what is already cached

Commons rather than a stock-photo site for three reasons: the search API needs no key, the
files are freely licensed, and — the one that actually decided it — Commons filenames and
categories are curated per dish, so "Kacchi Biryani" returns kacchi biryani. Keyword stock
APIs do not: the first attempt here used LoremFlickr and returned a photograph of a cat for
"rosogolla".

Only the standard library is imported, because this runs on the host, outside the bench
container and outside its virtualenv.
"""

import argparse
import json
import os
import sys
import time
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from rms.setup.demo_menu import MENU

API = "https://commons.wikimedia.org/w/api.php"

#: Commons rejects requests with no descriptive agent, and the policy asks for contact info.
USER_AGENT = "rms-demo-seeder/1.0 (https://github.com/rabi777/restaurant-manager)"

#: Wide enough that the POS thumbnail and the Desk form preview both stay sharp.
WIDTH = 800

#: Files smaller than this are usually icons, logos or diagrams rather than photographs.
MIN_BYTES = 20_000

DEFAULT_DEST = os.path.join(
	os.path.expanduser("~"),
	"development/rms_frappe/sites/rms_frappe.local/public/files/rms_demo",
)


def slug(item_code):
	return item_code.lower().replace("_", "-")


def _get(url):
	request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
	with urllib.request.urlopen(request, timeout=30) as response:
		return response.read()


def search_candidates(term, limit=6):
	"""Photo URLs for `term`, best match first.

	``filetype:bitmap`` keeps SVG diagrams and PDF menus out; those match dish names often
	enough to matter and never look like food.
	"""
	query = urllib.parse.urlencode(
		{
			"action": "query",
			"format": "json",
			"generator": "search",
			"gsrsearch": f"filetype:bitmap {term}",
			"gsrnamespace": 6,
			"gsrlimit": limit,
			"prop": "imageinfo",
			"iiprop": "url|size|extmetadata",
			"iiurlwidth": WIDTH,
		}
	)
	payload = json.loads(_get(f"{API}?{query}"))
	pages = (payload.get("query") or {}).get("pages") or {}

	# `generator=search` returns pages keyed by id in arbitrary order; `index` carries the
	# relevance rank, and dropping it would turn a ranked search into a random pick.
	ranked = sorted(pages.values(), key=lambda page: page.get("index", 999))

	out = []
	for page in ranked:
		info = (page.get("imageinfo") or [{}])[0]
		url = info.get("thumburl")
		if url:
			out.append((page["title"], url))
	return out


def fetch(term, dest_path):
	"""Download the first candidate for `term` that looks like a real photograph."""
	for title, url in search_candidates(term):
		try:
			blob = _get(url)
		except Exception as exc:  # one bad file must not stop the batch
			print(f"    ! {title}: {exc}")
			continue

		if len(blob) < MIN_BYTES:
			print(f"    - {title}: {len(blob)}b, too small")
			continue

		# nosemgrep - path built from a hardcoded slug, never from user input
		with open(dest_path, "wb") as handle:
			handle.write(blob)
		return title

	return None


def main():
	parser = argparse.ArgumentParser(description=__doc__)
	parser.add_argument("--dest", default=DEFAULT_DEST)
	parser.add_argument("--force", action="store_true", help="re-fetch cached images")
	args = parser.parse_args()

	os.makedirs(args.dest, exist_ok=True)

	sources = {}
	missing = []
	for row in MENU:
		path = os.path.join(args.dest, f"{slug(row['code'])}.jpg")

		if os.path.exists(path) and not args.force:
			print(f"  = {row['name']}")
			continue

		print(f"  > {row['name']}  ({row['image']})")
		title = fetch(row["image"], path)
		if title:
			sources[row["code"]] = title
			print(f"    {title}")
		else:
			missing.append(row["code"])
			print("    FAILED")

		time.sleep(0.4)  # Commons asks for serial, unhurried access from unauthenticated clients

	# Attribution: these are CC-licensed files, and a demo site that reproduces them should
	# be able to say where each one came from.
	manifest = os.path.join(args.dest, "SOURCES.json")
	if sources:
		existing = {}
		if os.path.exists(manifest):
			# nosemgrep - path built from a hardcoded slug, never from user input
			with open(manifest) as handle:
				existing = json.load(handle)
		existing.update(sources)
		# nosemgrep - path built from a hardcoded slug, never from user input
		with open(
			manifest, "w"
		) as handle:  # nosemgrep - path built from a hardcoded slug, never from user input
			json.dump(existing, handle, indent=2, sort_keys=True)

	print(f"\n{len(MENU) - len(missing)}/{len(MENU)} images in {args.dest}")
	if missing:
		print("missing: " + ", ".join(missing))


if __name__ == "__main__":
	main()
