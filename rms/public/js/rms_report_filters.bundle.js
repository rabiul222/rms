// Copyright (c) 2026, rabiul737@gmail.com and contributors
// For license information, please see license.txt

/**
 * Shared outlet-filter behaviour for the RMS query reports.
 *
 * Every RMS report takes `outlet` as `reqd: 1`. With no default that is a dead end: the
 * report throws an uncaught "Filter missing", draws no columns, and says nothing about
 * what is wrong — so every Reports link on the workspace lands on what reads as a
 * broken screen. (QA_FINDINGS BUG-01.)
 *
 * Call it from a report's `onload` **method**, not from a second `onload` key: two
 * `onload`s in one object literal is legal JavaScript and the last one silently wins.
 * That is how this fix stayed half-applied on two reports after it was written.
 *
 * The obvious fix, an ERPNext-style `default: frappe.defaults.get_user_default(...)`,
 * is not enough on its own: nothing in RMS has ever *set* an outlet user default, so a
 * fresh user still gets nothing. So this resolves one the first time it is needed —
 * cheaply, through `get_list`, which honours the User Permission predicates that are the
 * outlet tenancy boundary. A user restricted to one restaurant therefore defaults to
 * theirs, not to whichever sorts first globally.
 *
 * Lives in `app_include_js` because report `.js` files are loaded per-report and have no
 * other way to share code. If this bundle ever fails to load the reports degrade to their
 * previous behaviour rather than throwing — every call site uses `window.rms?.reports?.`
 * — and `qa_sweep.mjs` fails on the "Filter missing" console error, so it cannot regress
 * silently the way a mis-named bundle otherwise would.
 */
frappe.provide("rms.reports");

//: Resolved once per session. Reports are opened in sequence and re-render on every
//: filter change; re-querying for a value that cannot change mid-session is waste.
let cached_outlet = null;

/** The outlet to pre-fill, if one is already known. Synchronous by necessity — a filter's
 *  `default` is read while the filter is being constructed, so it cannot await. Returns
 *  undefined on the first report of a session; `ensure_outlet` fills it in after load. */
rms.reports.default_outlet = function () {
	return (
		cached_outlet ||
		// The race-free path: rms/boot.py resolves this server-side, so it is already
		// here when the filter is built. `ensure_outlet` below is now only a fallback for
		// a stale boot cache.
		frappe.boot?.rms_default_outlet ||
		frappe.defaults.get_user_default("rms_outlet") ||
		undefined
	);
};

/** Fill an empty outlet filter, then re-run the report.
 *
 * Called from each report's `onload`. Does nothing when the user arrived with an outlet
 * already chosen — via `default`, a saved filter, or a URL parameter — so it never
 * overrides a deliberate choice.
 */
rms.reports.ensure_outlet = async function (report) {
	const filter = report && report.get_filter && report.get_filter("outlet");
	if (!filter || filter.get_value()) return;

	if (!cached_outlet) {
		try {
			const rows = await frappe.db.get_list("RMS Restaurant Outlet", {
				filters: { is_active: 1 },
				fields: ["name"],
				order_by: "name asc",
				limit: 1,
			});
			cached_outlet = rows && rows.length ? rows[0].name : null;
		} catch (e) {
			// A user with no outlet permission legitimately resolves nothing. Leave the
			// filter empty and let Frappe's own mandatory-filter message stand.
			cached_outlet = null;
		}
	}
	if (!cached_outlet) return;

	// `set_value` on a report filter already triggers a refresh, so do not also call
	// report.refresh() — that runs the query twice on every report open.
	await filter.set_value(cached_outlet);
};
