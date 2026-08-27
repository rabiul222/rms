/**
 * Full-surface QA sweep — the automated half of docs/QA_PLAN.md.
 *
 * Where pos_flow.mjs drives ONE deep transactional journey, this walks EVERY screen
 * shallowly and answers the five cross-cutting questions on each: does it render as the
 * intended renderer (X-0), is the console clean (X-1), did any request fail (X-2), does
 * the layout hold (X-3), is every control reachable (X-4), is anything unstyled (X-5).
 *
 * It is deliberately NON-DESTRUCTIVE: it never clicks a control whose label matches
 * DESTRUCTIVE, so it can be pointed at a seeded demo site without wrecking it.
 *
 * Exits non-zero if any Blocker/Critical check fails. Full report at qa-report.json.
 */
import { chromium } from "playwright";
import { mkdirSync, writeFileSync } from "node:fs";

const BASE = process.env.RMS_BASE || "http://localhost:8005";
const USER = process.env.RMS_USER || "Administrator";
const PASS = process.env.RMS_PASS || "admin";
const HEADLESS = !!process.env.RMS_HEADLESS;
/** Reports need an outlet that actually has trade in the window, or a working report
 *  is indistinguishable from a broken one. `seed_demo` guarantees this one. */
const REPORT_OUTLET = process.env.RMS_REPORT_OUTLET || "_RMS Test Bistro";
const SHOTS = "shots/qa";

mkdirSync(SHOTS, { recursive: true });

// ---------------------------------------------------------------- surface ---

/** The four Desk pages, with the React root each MUST mount.
 *  Asserting items render is not sufficient: a wrong `app_include_js` key makes the
 *  page fall back to the vanilla renderer, which draws items too and looks fine. */
const DESK_PAGES = [
	{ route: "rms-pos", react: ".rms-pos-react", shell: ".rms-pos-shell" },
	{ route: "rms-floor", react: ".rms-floor-react", shell: null },
	// All four are React now — the KDS mounts `.rms-kds-react` (rms_kds.js:68) and Orders
	// mounts `.rms-orders-react` (rms_orders.js:59). Leaving these null meant the single
	// most valuable check in this sweep covered only half the Desk pages.
	{ route: "rms-kds", react: ".rms-kds-react", shell: null },
	{ route: "rms-orders", react: ".rms-orders-react", shell: null },
];

const DOCTYPES = [
	"RMS Restaurant Outlet",
	"RMS Floor Area",
	"RMS Dining Table",
	"RMS Order",
	"RMS Order Item",
	"RMS Order Item Modifier",
	"RMS Order Payment",
	"RMS POS Shift Session",
	"RMS KDS Station",
	"RMS KDS Station Item Group",
	"RMS KDS Ticket",
	"RMS KDS Ticket Item",
	"RMS Recipe",
	"RMS Recipe Ingredient",
	"RMS Printer",
	"RMS Reservation",
	"RMS Waitlist",
	"RMS Staff Shift",
	"RMS Shift Payment Reconciliation",
	"RMS Tip Pool",
	"RMS Tip Pool Entry",
];

const REPORTS = [
	"RMS Daily Sales Summary",
	"RMS Menu Engineering",
	"RMS Stock Variance",
	"RMS Void and Discount Audit",
	"RMS Active Orders",
	"RMS Kitchen Display",
	"RMS Reorder Suggestions",
];

/** Child-table DocTypes have no standalone list view worth asserting on — Frappe
 *  renders one, but it is never navigated to in the product. Reported, not failed. */
const CHILD_TABLES = new Set([
	"RMS Order Item",
	"RMS Order Item Modifier",
	"RMS Order Payment",
	"RMS KDS Station Item Group",
	"RMS KDS Ticket Item",
	"RMS Recipe Ingredient",
	"RMS Shift Payment Reconciliation",
	"RMS Tip Pool Entry",
]);

const scrub = (dt) => dt.toLowerCase().replace(/\s+/g, "-");

/** Never click these. A sweep that submits or deletes is not a sweep.
 *
 *  `chit` and `reprint` are here for a specific reason: RMSKDS.print_chit calls
 *  rms.api.printing.print_kitchen_ticket (a raw TCP connect to port 9100 that has no
 *  printer to answer it in dev, so it waits out the connect timeout) and then falls back
 *  to window.open(..., trigger_print=1) — a print dialog in a popup, which BLOCKS headed
 *  Chrome indefinitely. It hung a full sweep for 11 minutes before it was caught. */
const DESTRUCTIVE =
	/delete|remove|cancel|submit|amend|wipe|clear|reset|logout|sign out|void|close shift|settle|pay|print|reprint|chit|bump|fire|revert|trash|duplicate/i;

/** Frappe is chatty and dev has no socket.io proxy. Suppressing these is the difference
 *  between a report worth reading and 400 lines of noise — but the list stays narrow,
 *  because a blanket connectivity exemption would also hide a genuine break. */
const BENIGN =
	/socket\.io|websocket|realtime|favicon|\[Deprecation\]|ResizeObserver loop|Slow network|net::ERR_ABORTED.*socket/i;

// ------------------------------------------------------------------ state ---

const findings = [];
const visits = [];
let currentVisit = null;

const sev = { BLOCKER: 0, CRITICAL: 1, MAJOR: 2, MINOR: 3, INFO: 4 };

function finding(severity, check, screen, summary, detail) {
	findings.push({ severity, check, screen, summary, detail });
	const tag = severity.padEnd(8);
	console.log(`     ! ${tag} [${check}] ${summary}`);
	if (detail) console.log(`                ${String(detail).slice(0, 300)}`);
}

let step = 0;
const log = (msg) => console.log(`  ${String(++step).padStart(3, "0")}. ${msg}`);

/** No single screen may hold the run hostage. Anything that outlasts the budget is
 *  itself a finding — a screen a human would have given up on too. */
async function budget(label, ms, fn) {
	let timer;
	const bomb = new Promise((_, rej) => {
		timer = setTimeout(() => rej(new Error(`exceeded ${ms}ms budget`)), ms);
	});
	try {
		return await Promise.race([fn(), bomb]);
	} catch (e) {
		if (/budget/.test(e.message)) {
			finding("MAJOR", "Q3", label, `screen did not settle within ${ms / 1000}s`, e.message);
			return null;
		}
		throw e;
	} finally {
		clearTimeout(timer);
	}
}

// ------------------------------------------------------------------ waits ---

/** Frappe long-polls, so `networkidle` never fires. Wait on the app's own signals. */
async function settle(page, timeout = 45000) {
	await page
		.waitForFunction(
			() => !!(window.frappe && frappe.router && frappe.router.current_route),
			null,
			{
				timeout,
			}
		)
		.catch(() => {});
	await page
		.waitForFunction(
			() => {
				const f = document.querySelector(".freeze, .freeze-message-container");
				return !f || f.offsetParent === null;
			},
			null,
			{ timeout: 15000 }
		)
		.catch(() => {});
	// One paint after the router settles; Frappe renders list bodies on a microtask.
	await page.waitForTimeout(600);
}

// ----------------------------------------------------------------- checks ---

/** X-3: nothing may scroll the document sideways. Wide content must scroll inside
 *  its own container, never the body. */
async function checkOverflow(page, screen) {
	const o = await page.evaluate(() => ({
		scroll: document.documentElement.scrollWidth,
		client: document.documentElement.clientWidth,
	}));
	if (o.scroll > o.client + 1) {
		// Name the widest offender — "the page overflows" is not actionable.
		const culprit = await page.evaluate(() => {
			let worst = null;
			let max = 0;
			for (const el of document.querySelectorAll("body *")) {
				const r = el.getBoundingClientRect();
				if (r.width === 0 || r.height === 0) continue;
				const over = r.right - document.documentElement.clientWidth;
				if (over > max) {
					max = over;
					worst = `${el.tagName.toLowerCase()}.${String(el.className)
						.split(/\s+/)
						.slice(0, 3)
						.join(".")} (+${Math.round(over)}px)`;
				}
			}
			return worst;
		});
		finding(
			"MAJOR",
			"X-3",
			screen,
			`horizontal overflow: ${o.scroll}px content in a ${o.client}px viewport`,
			`widest offender: ${culprit}`
		);
	}
}

/** Frappe's own chrome — sidebar, awesomebar, navbar — is not ours to QA, and it
 *  reports the same ~33 collapsed anchors on every single screen. Scoping to the page
 *  content area is the difference between a report about RMS and a report about Frappe. */
const CONTENT = ".layout-main-section, .page-body, .page-content";
const CHROME =
	".navbar, .sidebar, .desk-sidebar, .awesomplete, .dropdown-menu, .frappe-list-sidebar, " +
	// Frappe's form sidebar (assignments, attachments, scroll-to-top) keeps its controls
	// zero-size until hover. 26 of the last run's 41 findings were these.
	".form-sidebar, .sidebar-menu, .list-sidebar, .scroll-to-top, .comment-box";

/** X-4: a control the user can see but cannot use, or cannot name.
 *  Zero-size and offscreen are functional bugs; a missing accessible name is the
 *  cheapest accessibility signal there is. */
async function checkDeadControls(page, screen) {
	const bad = await page.evaluate(
		({ content, chrome }) => {
			const out = { zero: [], offscreen: [], unnamed: [], scanned: 0, capped: false };
			const sel = "button, a[href], [role=button], .btn";
			const roots = document.querySelectorAll(content);
			let nodes = [];
			for (const root of roots) nodes.push(...root.querySelectorAll(sel));

			// The KDS board carries thousands of controls. Walking every ancestor of every
			// one of them with getComputedStyle is O(controls x depth) and ate the whole
			// 120s page budget three runs running. Mark the scrollable containers ONCE,
			// then a per-control check is a single closest() against that marker.
			for (const el of document.querySelectorAll(content + ", " + content + " *")) {
				const cs = getComputedStyle(el);
				if (
					/(auto|scroll)/.test(cs.overflowX + cs.overflowY) &&
					(el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1)
				)
					el.setAttribute("data-qa-scroller", "1");
			}

			// A sample is enough to characterise a screen; a full census of a 20,000-node
			// board is not worth the wall clock.
			const CAP = 600;
			if (nodes.length > CAP) {
				out.capped = true;
				nodes = nodes.slice(0, CAP);
			}
			out.scanned = nodes.length;

			for (const el of nodes) {
				if (el.closest(chrome)) continue;
				const cs = getComputedStyle(el);
				if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")
					continue;
				const r = el.getBoundingClientRect();
				const desc = `${el.tagName.toLowerCase()}${
					el.className ? "." + String(el.className).split(/\s+/)[0] : ""
				}`;
				const label = (
					el.getAttribute("aria-label") ||
					el.getAttribute("title") ||
					el.innerText ||
					""
				).trim();
				// A control inside a closed dropdown/modal has zero size legitimately.
				if (el.closest(".dropdown-menu:not(.show), .modal:not(.show), [hidden]")) continue;
				// `sr-only` / `visually-hidden` are *supposed* to have no visual box — they
				// exist for screen readers. Flagging them inverts the accessibility signal.
				if (el.matches(".sr-only, .visually-hidden, .screen-reader-only")) continue;
				// Quill's toolbar (Frappe's Text Editor control) collapses its buttons until
				// the editor takes focus. 12 zero-size ql-* buttons per form is Frappe, not us.
				if (el.className && /^ql-/.test(String(el.className))) continue;
				if (el.closest(".ql-toolbar, .ql-container")) continue;
				// Content that sits outside the viewport but INSIDE a horizontally scrollable
				// ancestor is reachable — that is the required pattern for a wide table, not a
				// defect. Only flag it when nothing between here and the body can scroll to it.
				const inScroller = !!el.closest("[data-qa-scroller]");

				if (r.width === 0 || r.height === 0) {
					out.zero.push(desc);
				} else if (
					!inScroller &&
					(r.right < 0 || r.bottom < 0 || r.left > innerWidth + 200)
				) {
					out.offscreen.push(`${desc} @ ${Math.round(r.left)},${Math.round(r.top)}`);
				}
				if (
					r.width > 0 &&
					r.height > 0 &&
					!label &&
					!el.querySelector("svg, img, use, .icon")
				) {
					out.unnamed.push(desc);
				}
			}
			return out;
		},
		{ content: CONTENT, chrome: CHROME }
	);
	if (bad.zero.length)
		finding(
			"MINOR",
			"X-4",
			screen,
			`${bad.zero.length} visible control(s) with zero size`,
			bad.zero.slice(0, 6).join(", ")
		);
	if (bad.offscreen.length)
		finding(
			"MAJOR",
			"X-4",
			screen,
			`${bad.offscreen.length} control(s) rendered offscreen`,
			bad.offscreen.slice(0, 6).join(", ")
		);
	if (bad.unnamed.length)
		finding(
			"MINOR",
			"X-4",
			screen,
			`${bad.unnamed.length} control(s) with no accessible name`,
			bad.unnamed.slice(0, 6).join(", ")
		);
}

/** X-5: the scoped preflight substitute (Tailwind's own is off) must reach every React
 *  root. Where it does not, bare <button>s keep the browser's grey bevel and
 *  `border-dashed` draws on all four sides because nothing zeroed the initial width. */
async function checkUnstyled(page, screen, reactRoot) {
	if (!reactRoot) return;
	const root = await page.locator(reactRoot).count();
	if (!root) return;
	const tells = await page.evaluate((sel) => {
		const out = [];
		const scope = document.querySelector(sel);
		if (!scope) return out;
		for (const el of scope.querySelectorAll("button")) {
			const cs = getComputedStyle(el);
			const r = el.getBoundingClientRect();
			if (r.width === 0 || r.height === 0) continue;
			// The UA bevel: a border-style of `outset` or the default ButtonFace background.
			if (cs.borderTopStyle === "outset" || cs.backgroundColor === "rgb(239, 239, 239)") {
				out.push(`unstyled <button> "${el.innerText.trim().slice(0, 24)}"`);
			}
			// The four-sided dashed box: dashed style with a non-zero width on all edges
			// when only one edge was intended.
			if (
				cs.borderTopStyle === "dashed" &&
				parseFloat(cs.borderTopWidth) > 0 &&
				parseFloat(cs.borderLeftWidth) > 0 &&
				parseFloat(cs.borderRightWidth) > 0 &&
				parseFloat(cs.borderBottomWidth) > 0 &&
				el.className.includes("border-dashed") &&
				!/border-[trbl]/.test(el.className)
			) {
				out.push(`four-sided border-dashed on "${el.innerText.trim().slice(0, 24)}"`);
			}
		}
		return out;
	}, reactRoot);
	if (tells.length)
		finding(
			"MAJOR",
			"X-5",
			screen,
			`${tells.length} unstyled-HTML tell(s) inside ${reactRoot}`,
			tells.slice(0, 5).join("; ")
		);
}

/** Frappe renders "Not Found" / permission errors as a 200 page body, so an HTTP
 *  status check alone misses them. */
async function checkNotFound(page, screen) {
	const body = await page
		.locator("body")
		.innerText()
		.catch(() => "");
	if (
		/not found|does not exist|Sorry, you are not permitted|Report .* not found/i.test(
			body.slice(0, 900)
		)
	) {
		const line = body
			.split("\n")
			.find((l) => /not found|does not exist|not permitted/i.test(l));
		finding("CRITICAL", "Q4", screen, "screen rendered a not-found / permission body", line);
		return false;
	}
	return true;
}

// ------------------------------------------------------------------ visit ---

async function visit(page, screen, url, opts = {}) {
	currentVisit = { screen, url, console: [], network: [] };
	visits.push(currentVisit);
	log(screen);

	try {
		await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
	} catch (e) {
		finding("CRITICAL", "Q1", screen, "navigation failed", e.message);
		return false;
	}
	await settle(page);

	// A child table (`istable = 1`) has no list view by design — Frappe 404s
	// `desk_page.getpage` for it and that is correct behaviour, not a defect. Filing it
	// would put eight fake CRITICALs at the top of the report.
	const ok = opts.childTable ? true : await checkNotFound(page, screen);

	// X-0 — the renderer assertion. This is the check that catches the silent fallback.
	if (opts.react) {
		const n = await page.locator(opts.react).count();
		if (n === 0) {
			finding(
				"CRITICAL",
				"X-0",
				screen,
				`React root ${opts.react} is missing — page fell back to the vanilla renderer`,
				"app_include_js must name the bundle by its assets.json key with the SOURCE extension (e.g. rms_pos.bundle.jsx)"
			);
		} else if (n > 1) {
			finding(
				"MAJOR",
				"X-0",
				screen,
				`${n} React roots mounted where 1 was expected`,
				opts.react
			);
		}
	}
	if (opts.shell && (await page.locator(opts.shell).count()) === 0) {
		finding("CRITICAL", "Q1", screen, `shell ${opts.shell} never rendered`);
	}

	await checkOverflow(page, screen);
	await checkDeadControls(page, screen);
	await checkUnstyled(page, screen, opts.react);

	// X-1 / X-2 are drained per-screen so a finding names the screen that caused it.
	for (const c of currentVisit.console) {
		if (BENIGN.test(c)) continue;
		if (opts.childTable && /404/.test(c)) continue;
		finding(
			c.startsWith("pageerror") ? "CRITICAL" : "MAJOR",
			"X-1",
			screen,
			"console error",
			c
		);
	}
	for (const n of currentVisit.network) {
		if (BENIGN.test(n.url)) continue;
		// See the childTable note above — the getpage 404 is the expected shape here.
		if (opts.childTable && /desk_page\.getpage/.test(n.url)) continue;
		const s = n.status >= 500 ? "CRITICAL" : "MAJOR";
		finding(
			s,
			"X-2",
			screen,
			`HTTP ${n.status} on ${n.method} ${n.url.replace(BASE, "")}`,
			n.body
		);
	}

	await page.screenshot({ path: `${SHOTS}/${screen.replace(/\W+/g, "_")}.png` }).catch(() => {});
	return ok;
}

// ----------------------------------------------------------------- probes ---

/** Q4 — every button must go somewhere. Clicks each non-destructive control and asserts
 *  SOMETHING changed: the URL, a dialog, or the DOM. A click that changes nothing is a
 *  dead end the user will hit too. */
async function probeButtons(page, screen, rootSel, limit = 8, deadlineMs = 60000) {
	const root = page.locator(rootSel);
	if ((await root.count()) === 0) return;
	const buttons = root.locator("button:visible, .btn:visible");
	const total = await buttons.count();
	let clicked = 0;

	// Its own deadline, checked between clicks. The outer `budget()` only RACES the
	// promise — it cannot cancel it, so without this the abandoned work kept running and
	// the KDS probe finally logged 80 screens later, after the guest checks. Every click
	// here refetches and re-renders the board, which on a 153-ticket seed is not cheap.
	const until = Date.now() + deadlineMs;

	for (let i = 0; i < total && clicked < limit; i++) {
		if (Date.now() > until) {
			log(`     probe deadline reached on ${screen} after ${clicked} click(s)`);
			break;
		}
		const b = buttons.nth(i);
		const label = ((await b.innerText().catch(() => "")) || "").trim().replace(/\s+/g, " ");
		if (!label || DESTRUCTIVE.test(label)) continue;

		// An already-selected toggle legitimately does nothing when clicked again.
		// Reporting that as a dead button is a probe artifact, not a defect — and the
		// class check alone is not enough, because these screens mark selection with
		// Tailwind utilities (bg-emerald-600) rather than a semantic `.active`. So also
		// ask the controller whether this button's label IS the current state.
		const alreadyOn = await b.evaluate((el) => {
			if (
				/\b(active|selected|is-active|rms-active)\b/.test(el.className) ||
				el.getAttribute("aria-pressed") === "true" ||
				el.getAttribute("aria-selected") === "true"
			)
				return true;

			// Toggle groups here mark the selected member with `btn-primary` (the floor
			// plan's area chips) or a Tailwind background (the POS order types) rather
			// than a semantic `.active`. Detect the GROUP first — a lone btn-primary is a
			// real primary action and must still be probed.
			const parent = el.parentElement;
			if (!parent) return false;
			const siblings = Array.from(parent.children).filter(
				(s) => s.tagName === el.tagName && s !== el
			);
			if (siblings.length === 0) return false;

			const distinct = (n) =>
				String(n.className)
					.split(/\s+/)
					.filter((c) => /^(btn-primary|bg-|text-white|ring-)/.test(c))
					.sort()
					.join(" ");
			const mine = distinct(el);
			if (!mine) return false;
			// Selected iff this member's highlight classes differ from every sibling's.
			return siblings.every((s) => distinct(s) !== mine);
		});

		const isCurrentState = await page
			.evaluate((lbl) => {
				const w = window.cur_page && cur_page.page;
				const c = w && (w.rms_pos || w.rms_floor || w.rms_kds || w.rms_orders);
				if (!c) return false;
				// An area chip's innerText is "<area name> <table count>" (the count is a
				// badge inside the button), so an exact match never fires. Compare on the
				// prefix, and resolve active_area (a record name) to its title first.
				const active = (c.areas || []).find((a) => a.name === c.active_area);
				const activeTitle = active && (active.area_name || active.title || active.label);
				const exact = [
					c.order_type,
					c.outlet,
					c.active_area,
					c.active_station,
					c.status_filter,
				];
				if (exact.some((v) => v && String(v).trim() === lbl)) return true;
				return !!(activeTitle && lbl.startsWith(String(activeTitle).trim()));
			}, label)
			.catch(() => false);

		if (alreadyOn || isCurrentState) continue;

		const snap = async () => ({
			url: page.url(),
			modals: await page.locator(".modal.show").count(),
			// A cheap structural signature, not the markup. Reading `innerHTML` here cost
			// the KDS its whole 120s budget — that board is 1.1MB across 20,499 nodes and
			// this runs twice per probed button. Node count plus the class attributes
			// (where a toggle actually shows) catches the same changes for a fraction of
			// the serialisation.
			html: await root
				.evaluate((el) => {
					let classes = "";
					const kids = el.querySelectorAll("*");
					for (const n of kids)
						classes +=
							n.className && typeof n.className === "string" ? n.className : "";
					return `${kids.length}:${classes.length}:${el.textContent.length}`;
				})
				.catch(() => ""),
			// The controller is the source of truth for state React only reflects.
			state: JSON.stringify(
				await page
					.evaluate(() => {
						const w = window.cur_page && cur_page.page;
						const c = w && (w.rms_pos || w.rms_floor || w.rms_kds || w.rms_orders);
						if (!c) return null;
						return {
							outlet: c.outlet,
							order_type: c.order_type,
							cart: (c.cart || []).length,
						};
					})
					.catch(() => null)
			),
		});

		const before = await snap();
		try {
			await b.click({ timeout: 4000 });
		} catch {
			continue;
		}
		clicked++;
		await page.waitForTimeout(700);
		const after = await snap();

		const why = [];
		if (before.url !== after.url) why.push("url");
		if (before.modals !== after.modals) why.push("dialog");
		if (before.html !== after.html) why.push("dom");
		if (before.state !== after.state) why.push("state");
		if (!why.length) {
			finding(
				"MAJOR",
				"Q4",
				screen,
				`button "${label}" did nothing`,
				"no URL, dialog, DOM, or controller-state change after click"
			);
		}

		// Close whatever opened, so the next click starts from a known state.
		if (after.modals > before.modals) {
			await page.keyboard.press("Escape").catch(() => {});
			await page.waitForTimeout(300);
		}
		if (after.url !== before.url) {
			await page.goBack({ waitUntil: "domcontentloaded" }).catch(() => {});
			await settle(page);
		}
	}
	if (clicked) log(`     probed ${clicked} control(s) on ${screen}`);
}

/** Q5 — a mandatory-field form must refuse an empty save with a readable message,
 *  not a traceback and not a silent no-op. */
async function probeEmptySave(page, screen) {
	const save = page.locator(".primary-action:visible, button:has-text('Save'):visible").first();
	if ((await save.count()) === 0) return;
	const before = page.url();
	await save.click({ timeout: 4000 }).catch(() => {});
	await page.waitForTimeout(1200);

	const msg = await page
		.locator(
			".modal.show .modal-body, .msgprint, .desk-alert, .form-message, .has-error .help-box"
		)
		.first()
		.innerText()
		.catch(() => "");

	if (/Traceback|<class '|frappe\.exceptions|pydantic/i.test(msg)) {
		finding("MAJOR", "Q5", screen, "empty save surfaced a raw traceback", msg.slice(0, 200));
	} else if (!msg && page.url() === before) {
		const invalid = await page.locator(".has-error, [data-fieldtype].error").count();
		if (invalid === 0)
			finding(
				"MINOR",
				"Q5",
				screen,
				"empty save gave no feedback",
				"no message, no field marked invalid, no navigation"
			);
	}
	await page.keyboard.press("Escape").catch(() => {});
	await page.waitForTimeout(300);
}

// -------------------------------------------------------------------- run ---

async function run() {
	const browser = await chromium.launch({
		headless: HEADLESS,
		channel: process.env.RMS_CHANNEL || "chrome",
		slowMo: HEADLESS ? 0 : 120,
	});
	const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });

	// Belt and braces around the print path (see DESTRUCTIVE). A label-based skip only
	// works when the control HAS a label — an icon-only chit button would slip through
	// and hang the run, so neutralise the two APIs that can block the browser.
	await context.addInitScript(() => {
		window.print = () => console.warn("[qa_sweep] window.print() suppressed");
		const realOpen = window.open;
		window.open = (...a) => {
			console.warn("[qa_sweep] window.open() suppressed:", a[0]);
			return null;
		};
		window.__qa_realOpen = realOpen;
	});

	const page = await context.newPage();

	// A native alert/confirm/beforeunload blocks every subsequent action until handled.
	page.on("dialog", (d) => d.dismiss().catch(() => {}));
	// Any popup that still gets through is closed rather than left to steal focus.
	context.on("page", (p) => {
		if (p !== page) p.close().catch(() => {});
	});

	page.on("console", (m) => {
		if (m.type() === "error" && currentVisit) currentVisit.console.push(m.text());
	});
	page.on("pageerror", (e) => {
		if (currentVisit) currentVisit.console.push(`pageerror: ${e.message}`);
	});
	page.on("response", async (r) => {
		if (!currentVisit) return;
		if (r.status() < 400) return;
		// 403 on a permission probe is information, not a defect; still recorded.
		let body = "";
		try {
			body = (await r.text()).slice(0, 200).replace(/\s+/g, " ");
		} catch {
			/* body already consumed or binary */
		}
		currentVisit.network.push({
			url: r.url(),
			status: r.status(),
			method: r.request().method(),
			body,
		});
	});

	console.log(`\n  RMS QA sweep — ${BASE}\n`);

	// ------------------------------------------------------------- login ---
	currentVisit = { screen: "login", url: `${BASE}/login`, console: [], network: [] };
	visits.push(currentVisit);
	await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
	await page.fill("#login_email", USER);
	await page.fill("#login_password", PASS);
	await page.click("button.btn-login, .btn-login, button[type=submit]");
	try {
		await page.waitForURL(/\/(app|desk)/, { timeout: 40000 });
	} catch {
		finding("BLOCKER", "Q1", "login", "login did not reach the Desk", page.url());
		await finish(browser);
		return;
	}
	log(`logged in as ${USER}`);

	// Let the Desk finish booting BEFORE the first screen is attributed. A cold boot (one
	// with `bootinfo` freshly dropped) fires requests that a warm one does not — including
	// a stray 404 for an Image at `/undefined` that comes from Frappe/ERPNext's own boot,
	// not from RMS. Without this settle it lands in whichever visit happens to be open and
	// gets reported against that screen; it was blamed on workspace/rms for a whole run.
	await settle(page);
	await page.waitForTimeout(2500);
	for (const c of currentVisit.console) {
		if (!BENIGN.test(c)) finding("MAJOR", "X-1", "login", "console error during boot", c);
	}
	for (const n of currentVisit.network) {
		if (!BENIGN.test(n.url))
			finding(
				"MINOR",
				"X-2",
				"login",
				`HTTP ${n.status} on ${n.method} ${n.url.replace(BASE, "")}`,
				"raised during Desk boot, before any RMS screen was opened"
			);
	}

	// --------------------------------------------------- C-01 workspace ---
	await visit(page, "workspace/rms", `${BASE}/app/rms`);
	const cards = await page
		.locator(".widget.links-widget-box, .desk-sidebar-item, .link-item")
		.count();
	log(`     workspace shows ${cards} link/card node(s)`);

	// Every workspace link must resolve — the Q4 sweep at its widest.
	const links = await page.evaluate(() =>
		Array.from(document.querySelectorAll(".link-item, .widget .link-content a, a.link-item"))
			.map((a) => ({ label: (a.innerText || "").trim(), href: a.getAttribute("href") }))
			.filter((l) => l.href && l.label)
	);
	log(`     ${links.length} workspace link(s) discovered`);

	// -------------------------------------------------- C-02/05/08 pages ---
	for (const p of DESK_PAGES) {
		const screen = `page/${p.route}`;
		await budget(screen, 120000, async () => {
			await visit(page, screen, `${BASE}/app/${p.route}`, {
				react: p.react,
				shell: p.shell,
			});
			await probeButtons(page, screen, ".page-body", 6);
		});
	}

	// ---------------------------------------------------- C-10 doctypes ---
	for (const dt of DOCTYPES) {
		const slug = scrub(dt);
		const isChild = CHILD_TABLES.has(dt);
		const screen = `list/${slug}`;
		const ok = await visit(page, screen, `${BASE}/app/${slug}`, { childTable: isChild });
		if (isChild) {
			// A child table having no list view is expected, not a defect.
			log(`     (child table — no list view by design)`);
			continue;
		}
		if (!ok) continue;

		// The `tab`-prefix trap shows up as a 404 on the list view specifically.
		const rows = await page.locator(".list-row-container, .list-row").count();
		log(`     ${rows} row(s)`);

		await visit(page, `new/${slug}`, `${BASE}/app/${slug}/new`);
		await probeEmptySave(page, `new/${slug}`);
	}

	// ----------------------------------------------------- C-11 reports ---
	// Each report is visited TWICE, because the two visits answer different questions:
	// bare (what a manager gets clicking the workspace link) and filtered (does the
	// report actually work). Only testing bare would report "every report is broken";
	// only testing filtered would miss that the workspace link lands on a dead screen.
	for (const rep of REPORTS) {
		const enc = encodeURIComponent(rep);

		const bare = `report/${rep} (no filter)`;
		await visit(page, bare, `${BASE}/app/query-report/${enc}`);
		const missing = currentVisit.console.some((c) => /Filter missing/i.test(c));
		if (missing) {
			finding(
				"MAJOR",
				"TC-11-1",
				bare,
				"opening the report from the workspace throws 'Filter missing' and renders nothing",
				"`outlet` is reqd:1 with no default. ERPNext's convention is a default from user defaults — without one, every report link is a dead end."
			);
		}

		const filtered = `report/${rep}`;
		await visit(
			page,
			filtered,
			`${BASE}/app/query-report/${enc}?outlet=${encodeURIComponent(REPORT_OUTLET)}`
		);
		// A Script Report runs server-side — wait for the grid or a settled empty state.
		await page
			.waitForFunction(
				() => {
					if (document.querySelector(".dt-row")) return true;
					const m = document.querySelector(".msg-box, .no-result");
					return m && !/Loading/i.test(m.innerText);
				},
				null,
				{ timeout: 45000 }
			)
			.catch(() => {});
		const rows = await page.locator(".dt-row").count();
		const cols = await page
			.locator(".dt-header .dt-cell, .dt-header .dt-cell__content")
			.count();
		// Frappe's datatable draws no header at all for an empty result — it shows
		// "Nothing to show" instead. So zero columns is only a render failure when there
		// were rows to draw; otherwise the right question is whether an empty state exists.
		const emptyState = await page
			.locator(".layout-main-section")
			.innerText()
			.then((t) => /nothing to show|no data|no result/i.test(t))
			.catch(() => false);
		log(
			`     ${rows} row(s), ${cols} column(s) with outlet=${REPORT_OUTLET}${
				emptyState ? " (empty state shown)" : ""
			}`
		);
		if (rows > 0 && cols === 0) {
			finding(
				"CRITICAL",
				"TC-11-1",
				filtered,
				"report returned rows but rendered no columns",
				"server-side the report returns columns, so this is a render failure"
			);
		} else if (rows === 0 && !emptyState) {
			finding(
				"MINOR",
				"Q3",
				filtered,
				"report returned nothing and showed no empty state",
				"a blank grid reads as a broken screen"
			);
		}
	}

	// ------------------------------------------- C-12 guest QR (logged out) ---
	const guest = await context.browser().newContext({ viewport: { width: 390, height: 844 } });
	const gp = await guest.newPage();
	gp.on("console", (m) => {
		if (m.type() === "error" && currentVisit) currentVisit.console.push(m.text());
	});
	gp.on(
		"pageerror",
		(e) => currentVisit && currentVisit.console.push(`pageerror: ${e.message}`)
	);

	for (const [name, token] of [
		["guest/no-token", ""],
		["guest/bad-token", "not-a-real-token-000"],
	]) {
		currentVisit = {
			screen: name,
			url: `${BASE}/table?token=${token}`,
			console: [],
			network: [],
		};
		visits.push(currentVisit);
		log(name);
		await gp
			.goto(`${BASE}/table?token=${token}`, { waitUntil: "domcontentloaded" })
			.catch(() => {});
		await gp.waitForTimeout(1200);
		const body = await gp
			.locator("body")
			.innerText()
			.catch(() => "");
		if (/Traceback|<class '|frappe\.exceptions/i.test(body)) {
			finding(
				"CRITICAL",
				"TC-12-2",
				name,
				"guest route leaked a traceback to an unauthenticated visitor",
				body.slice(0, 200)
			);
		} else if (/login/i.test(gp.url())) {
			finding("INFO", "TC-12-2", name, "guest route redirected to login", gp.url());
		} else {
			log(`     refused cleanly (${body.trim().split("\n")[0]?.slice(0, 80)})`);
		}
		await gp.screenshot({ path: `${SHOTS}/${name.replace(/\W+/g, "_")}.png` }).catch(() => {});
	}

	// The two cases above are both refusals, so a guest page that had stopped working
	// entirely would sweep clean. Walk the happy path as well, with a real token — and note
	// the query key is `t`, which is what rms/www/table.html actually reads.
	const qrToken = await page
		.evaluate(async (outlet) => {
			const r = await frappe.call({
				method: "frappe.client.get_list",
				args: {
					doctype: "RMS Dining Table",
					filters: { outlet, is_active: 1 },
					fields: ["qr_token"],
					limit: 1,
				},
			});
			return (r.message[0] || {}).qr_token;
		}, REPORT_OUTLET)
		.catch(() => null);

	if (!qrToken) {
		finding(
			"INFO",
			"TC-12-3",
			"guest/menu",
			"no table token available, guest happy path not swept",
			`outlet ${REPORT_OUTLET}`
		);
	} else {
		const url = `${BASE}/table?t=${encodeURIComponent(qrToken)}`;
		currentVisit = { screen: "guest/menu", url, console: [], network: [] };
		visits.push(currentVisit);
		log("guest/menu");

		await gp.goto(url, { waitUntil: "domcontentloaded" }).catch(() => {});
		const loaded = await gp
			.waitForSelector(".g-item", { timeout: 20000 })
			.then(() => true)
			.catch(() => false);

		if (!loaded) {
			finding(
				"CRITICAL",
				"TC-12-3",
				"guest/menu",
				"a valid table code did not load the menu",
				(
					await gp
						.locator("body")
						.innerText()
						.catch(() => "")
				).slice(0, 200)
			);
		} else {
			if (!(await gp.locator("#g-search").count())) {
				finding("MAJOR", "TC-12-3", "guest/menu", "menu search is missing", "#g-search");
			}
			const closed = (await gp.locator(".g-closed").count()) > 0;
			if (closed) {
				if (await gp.locator("#g-bar-view, .g-qty").count()) {
					finding(
						"MAJOR",
						"TC-12-3",
						"guest/menu",
						"closed service still shows ordering controls",
						"#g-bar-view, .g-qty"
					);
				}
			} else if (!(await gp.locator("#g-bar-view").count())) {
				finding("MAJOR", "TC-12-3", "guest/menu", "basket bar is missing", "#g-bar-view");
			}
			const n = await gp.locator(".g-item").count();
			log(`     menu loaded for a real token (${n} items)`);
		}
		await gp.screenshot({ path: `${SHOTS}/guest_menu.png` }).catch(() => {});
	}

	await guest.close();

	await finish(browser);
}

async function finish(browser) {
	await browser.close().catch(() => {});

	findings.sort((a, b) => sev[a.severity] - sev[b.severity]);
	const counts = findings.reduce((a, f) => ((a[f.severity] = (a[f.severity] || 0) + 1), a), {});

	writeFileSync(
		"qa-report.json",
		JSON.stringify(
			{ base: BASE, at: new Date().toISOString(), counts, findings, visits },
			null,
			2
		)
	);

	console.log(`\n  ${"=".repeat(64)}`);
	console.log(`  Screens visited : ${visits.length}`);
	console.log(`  Findings        : ${findings.length}`);
	for (const s of ["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"]) {
		if (counts[s]) console.log(`    ${s.padEnd(9)} ${counts[s]}`);
	}
	console.log(`  Report          : qa-report.json`);
	console.log(`  Screenshots     : ${SHOTS}/`);
	console.log(`  ${"=".repeat(64)}\n`);

	// Exit criteria: zero Blocker, zero Critical.
	if (counts.BLOCKER || counts.CRITICAL) process.exitCode = 1;
}

run().catch((e) => {
	console.error("\n  sweep aborted:", e);
	process.exitCode = 1;
});
