/**
 * Active Orders board, in React.
 *
 * The POS used to carry this as a strip across the top. It did not earn the space —
 * measured, it took a fifth of the till's vertical budget to show reference information
 * beside the one thing a cashier is actually doing, and the per-type filter row it
 * needed repeated the four words of the order-type control directly above it.
 *
 * Given a page of its own it can be what it should have been: grouped by what happens
 * next, filterable, and readable across a pass counter rather than squeezed into pills.
 * The till keeps only the signal — a count chip that links here.
 *
 * Same contract as the other two React screens: the Desk controller owns loading and
 * routing, this file owns the picture and calls nothing.
 *
 * Design revision (rms-design pass):
 *   1. Columns are panels now: a bordered card with a tinted header band per status.
 *      Five bare stacks used to read as one wide block with labels floating over it.
 *   2. Late orders are marked by a bold rose age and nothing else. A stripe and a
 *      tinted card were tried and removed: the stripe read as a red shadow hanging
 *      off the card, and the tint never rendered at all (see OrderCard).
 *   3. The order-type filter sits inside a bordered tray so the five pills read as
 *      one segmented control, not as loose buttons competing with the column headers.
 *   4. The order name footer moved to 12px at medium weight — 11px at 400 was
 *      illegible from across a pass counter.
 */

import React, { useEffect, useMemo, useState } from "react";

import { createRoot } from "react-dom/client";

/* ------------------------------------------------------------------- helpers -- */

//: Statuses in service order, which is also the order a manager scans them in: what
//: needs cooking, what needs running, what needs paying.
const COLUMNS = [
	["In Progress", "In the kitchen"],
	["Ready", "Ready to run"],
	["Served", "On the table"],
	["Billed", "Awaiting payment"],
	// Renamed from "Not fired". A draft used to mean only a POS order someone abandoned
	// mid-ring; now it is mostly a guest's scanned order waiting on a human, and the column
	// is the only place that decision gets made.
	["Draft", "Awaiting approval"],
];

//: Each column carries dot + chip + header-band colours, so the panel's identity is
//: readable at a glance without parsing the header text. Tones are tied to status
//: meaning, not to the brand palette, so they survive a brand refresh.
const TONE = {
	"In Progress": {
		chip: "bg-amber-100 text-amber-900",
		dot: "bg-amber-500",
		band: "border-amber-200 bg-amber-50/60",
	},
	Ready: {
		chip: "bg-emerald-100 text-emerald-900",
		dot: "bg-emerald-600",
		band: "border-emerald-200 bg-emerald-50/60",
	},
	Served: {
		chip: "bg-slate-100 text-slate-700",
		dot: "bg-slate-400",
		band: "border-slate-200 bg-slate-50",
	},
	Billed: {
		chip: "bg-blue-100 text-blue-900",
		dot: "bg-blue-500",
		band: "border-blue-200 bg-blue-50/60",
	},
	// Violet, not the old slate. This column now carries the only work on the board that
	// nobody has started, and slate-on-slate read as the quietest panel of the five when it
	// wants to be the loudest. Every other hue here is spoken for: amber is In Progress,
	// rose is lateness, blue is Billed, slate is Served.
	Draft: {
		chip: "bg-violet-100 text-violet-900",
		dot: "bg-violet-500",
		band: "border-violet-200 bg-violet-50/60",
	},
};

//: Table numbers are free text: some sites number them "5", others name them "T5" or
//: "Patio 2". Prefix only the bare numbers, or a site using "T5" gets "TT5".
const tableLabel = (n) => (/^\d+$/.test(String(n)) ? `Table ${n}` : String(n));

const ago = (m) => {
	if (m < 1) return __("just now");
	if (m < 60) return __("{0} min", [m]);
	if (m < 24 * 60) return __("{0}h {1}m", [Math.floor(m / 60), m % 60]);
	return __("{0}d {1}h", [Math.floor(m / (24 * 60)), Math.floor((m % (24 * 60)) / 60)]);
};

//: When an order stops being merely old and starts being a complaint. Not configurable
//: yet — a per-outlet threshold belongs on RMS Restaurant Outlet, and inventing the
//: field here would put it in two places.
const LATE_MINUTES = 20;
const STALE_MINUTES = 60;

const urgencyOf = (order) => {
	if (order.status === "Served") return "fresh";
	if (order.age_minutes >= STALE_MINUTES) return "stale";
	if (order.age_minutes >= LATE_MINUTES) return "late";
	return "fresh";
};

function BoardMetric({ label, value, tone = "slate" }) {
	const cls = {
		teal: "text-teal-700",
		amber: "text-amber-700",
		rose: "text-rose-700",
		violet: "text-violet-800",
		slate: "text-slate-700",
	}[tone];

	return (
		<div className="min-w-[118px] rounded-lg border border-slate-200 bg-white px-[14px] py-[9px]">
			<div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">{label}</div>
			<div className={`mt-1 text-2xl font-bold tabular-nums ${cls}`}>{value}</div>
		</div>
	);
}

/* -------------------------------------------------------------------- pieces -- */

/* `shrink-0` on the card is load-bearing, not decoration. The column body it sits in is
   a flex column, so every card is a flex item and inherits the default flex-shrink: 1.
   A full kitchen — 60 tickets in one column — squashed each card from its 94px content
   height down to 30px, and the card's own overflow-hidden clipped the rest: the board
   showed a stack of table numbers with no item count, no total and no order id.
   `overflow-y-auto` on the parent does not prevent this. Flex items shrink first and
   only overflow once they have hit min-content, so the scrollbar appears and the cards
   are ruined anyway. */
function OrderCard({ order, onOpen, onPay, onSplit, onAdd, onAccept, onReject }) {
	const urgency = urgencyOf(order);
	const late = urgency === "late";
	const stale = urgency === "stale";
	// A draft has not been submitted, so there is nothing to take money against yet.
	const billable = order.docstatus === 1;
	// Waiting on a human, in one of two shapes: a whole scanned order nobody has accepted
	// yet, or a round the guest added to a bill that is already cooking. The buttons are
	// the same and so is the endpoint — only the blast radius differs, which the label
	// below spells out so nobody approves a dessert thinking they are approving a table.
	const pendingItems = cint(order.pending_items);
	const pending = (order.docstatus === 0 && order.order_source === "QR") || pendingItems > 0;
	// Guarded in the UI as well as on the server. accept_guest_order is idempotent, but a
	// double-tap on a slow connection would otherwise fire two calls and show two alerts.
	const [busy, setBusy] = useState(false);

	const act = (fn) => {
		if (busy) return;
		setBusy(true);
		// No `finally` to clear it: a successful accept removes this card from the column
		// on the next refresh, and re-enabling the button in the gap invites a second press
		// against an order that has already moved.
		Promise.resolve(fn(order.name)).catch(() => setBusy(false));
	};

	return (
		<div
			className={`rms-order-card relative w-full shrink-0 overflow-hidden rounded-lg border bg-white p-[14px] text-left transition hover:border-slate-300 ${
				late
					? "border-rose-200 ring-1 ring-rose-100"
					: stale
					? "border-slate-300 ring-1 ring-slate-200"
					: "border-slate-200"
			}`}
			data-name={order.name}
			data-late={late ? "1" : "0"}
			data-urgency={urgency}
		>
			{/* The card body opens the record; Pay and Split are their own controls below.
			    It stopped being one big <button> when those arrived — a button inside a
			    button is invalid, and browsers resolve it by dropping the inner one. */}
			<button
				type="button"
				onClick={() => onOpen(order.name)}
				className="block w-full text-left"
			>
				{/* No stripe, no tint, no glow on a late card. The bar that used to sit
			    across the top edge read as a red shadow hanging off the card rather
			    than as part of it — and it was carrying the signal alone, because the
			    `border-rose-300` / `bg-rose-50/50` pair beside it never applied:
			    Frappe's desk bundle ships `.border` and `.bg-white` as `!important`
			    utilities and they beat any specificity Tailwind can offer. Same
			    collision as the `p-*` / `m-*` one documented in the development notes, in colour.

			    Lateness reads off the age below, which is what you are scanning for
			    anyway and is already rose and bold. */}
				<div className="flex items-baseline justify-between gap-2">
					<span className="truncate text-sm font-bold text-slate-900">
						{order.table_number
							? tableLabel(order.table_number)
							: __(order.order_type)}
					</span>
					<span
						className={`shrink-0 tabular-nums ${
							late
								? "text-xs font-bold text-rose-600"
								: stale
								? "text-xs font-bold text-slate-500"
								: "text-xs font-semibold text-slate-400"
						}`}
					>
						{ago(order.age_minutes)}
					</span>
				</div>

				<div className="mt-2 flex flex-wrap items-center gap-1.5">
					<span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600">
						{__("{0} item(s)", [Math.round(order.total_qty || 0)])}
					</span>
					{late && (
						<span className="rounded-full bg-rose-50 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider text-rose-700 ring-1 ring-rose-200">
							{__("Late")}
						</span>
					)}
					{stale && (
						<span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider text-slate-600 ring-1 ring-slate-200">
							{__("Stale")}
						</span>
					)}
					<span className="ml-auto shrink-0 text-sm font-semibold tabular-nums text-slate-800">
						{format_currency(order.grand_total || 0)}
					</span>
				</div>

				{order.order_source !== "POS" && (
					<div className="mt-1.5 flex items-center gap-2">
						<span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-500">
							{__(order.order_source)}
						</span>
					</div>
				)}

				{/* The one place a guest note is ever read. `guest_notes` was written by
				    every QR order since the field existed and displayed by nothing, so an
				    allergy typed on a phone reached no one. Rendered in every column, not
				    just Draft, so it keeps travelling after the order is accepted. */}
				{order.guest_notes && (
					<div className="rms-order-note mt-1.5 rounded-lg bg-amber-50 px-2 py-1 text-xs leading-snug text-amber-900">
						{order.guest_notes}
					</div>
				)}

				<div className="mt-1.5 truncate text-xs font-medium text-slate-400">
					{order.name}
				</div>
			</button>

			{pendingItems > 0 && (
				<div className="rms-order-pending mt-2 rounded-md bg-violet-50 px-2 py-1 text-xs font-semibold text-violet-800 ring-1 ring-violet-200">
					{__("{0} new item(s) to approve", [pendingItems])}
				</div>
			)}

			{pending && (
				<div className="mt-2.5 flex gap-1.5 border-t border-slate-100 pt-2.5">
					<button
						type="button"
						disabled={busy}
						onClick={() => act(onAccept)}
						className="rms-order-accept h-8 flex-1 rounded-md bg-emerald-600 px-3 text-xs font-bold text-white transition hover:bg-emerald-700 disabled:opacity-50"
					>
						{__("Accept")}
					</button>
					<button
						type="button"
						disabled={busy}
						onClick={() => act(onReject)}
						className="rms-order-reject h-8 rounded-md border border-slate-200 px-2.5 text-xs font-semibold text-slate-600 transition hover:border-rose-300 hover:text-rose-700 disabled:opacity-50"
					>
						{__("Turn down")}
					</button>
				</div>
			)}

			{/* `settle_order` refuses a bill with an unapproved round on it, so offering Pay
			    here would be an error message dressed as a button. */}
			{billable && pendingItems === 0 && (
				<div className="mt-2.5 flex items-center gap-1.5 border-t border-slate-100 pt-2.5">
					<button
						type="button"
						onClick={() => onPay(order.name)}
						className="rms-order-pay h-8 min-w-[72px] flex-[1.25] rounded-md bg-slate-900 px-3 text-xs font-bold text-white transition hover:bg-slate-700"
					>
						{__("Pay")}
					</button>
					<button
						type="button"
						onClick={() => onAdd(order.name)}
						className="rms-order-add h-8 w-[56px] rounded-md border border-slate-200 px-2 text-xs font-semibold text-slate-600 transition hover:border-slate-300 hover:text-slate-900"
					>
						{__("Add")}
					</button>
					<button
						type="button"
						onClick={() => onSplit(order.name)}
						className="rms-order-split h-8 w-[56px] rounded-md border border-slate-200 px-2 text-xs font-semibold text-slate-600 transition hover:border-slate-300 hover:text-slate-900"
					>
						{__("Split")}
					</button>
				</div>
			)}
		</div>
	);
}

function Column({ status, label, orders, onOpen, onPay, onSplit, onAdd, onAccept, onReject }) {
	const tone = TONE[status] || TONE.Draft;
	const stale = orders.filter((o) => urgencyOf(o) === "stale").length;
	return (
		<div className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-slate-200 bg-white">
			{/* Header band: tinted per status, bottom-bordered, so each column reads
			    as its own panel rather than a continuation of the page background. */}
			<div className={`flex items-center gap-2 border-b px-3 py-2.5 ${tone.band}`}>
				<i className={`inline-block h-2 w-2 rounded-full ${tone.dot}`} />
				<span className="text-sm font-semibold text-slate-700">{__(label)}</span>
				<span
					className={`rounded-full px-2 py-0.5 text-xs font-semibold tabular-nums ${tone.chip}`}
				>
					{orders.length}
				</span>
				{stale > 0 && (
					<span className="ml-auto rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider text-slate-500 ring-1 ring-slate-200">
						{__("{0} stale", [stale])}
					</span>
				)}
			</div>
			<div className="flex flex-1 flex-col gap-2 overflow-y-auto p-2.5 pr-2">
				{!orders.length ? (
					<div className="rounded-xl border border-dashed border-slate-200 py-6 text-center text-xs text-slate-400">
						{__("Nothing here")}
					</div>
				) : (
					orders.map((o) => (
						<OrderCard
							key={o.name}
							order={o}
							onOpen={onOpen}
							onPay={onPay}
							onSplit={onSplit}
							onAdd={onAdd}
							onAccept={onAccept}
							onReject={onReject}
						/>
					))
				)}
			</div>
		</div>
	);
}

/* --------------------------------------------------------------------- board -- */

const TYPES = ["Dine-In", "Takeaway", "Counter", "Delivery"];

function Board({ controller }) {
	const [s, setState] = useState(null);
	const [type, setType] = useState(null);

	useEffect(() => {
		controller.onState = (next) => setState(next);
		controller.push_state();
		return () => {
			controller.onState = null;
		};
	}, [controller]);

	const orders = s ? s.orders : [];

	// Counts come off the same fetched rows the columns render, never a second query —
	// a badge that disagrees with the list below it is worse than no badge.
	const counts = useMemo(() => {
		const by = {};
		orders.forEach((o) => {
			by[o.order_type] = (by[o.order_type] || 0) + 1;
		});
		return by;
	}, [orders]);

	const shown = type ? orders.filter((o) => o.order_type === type) : orders;
	const summary = useMemo(() => {
		const rows = shown;
		return {
			active: rows.length,
			kitchen: rows.filter((o) => o.status === "In Progress" || o.status === "Ready").length,
			payment: rows.filter((o) => o.status === "Billed").length,
			approval: rows.filter((o) => o.status === "Draft").length,
			late: rows.filter((o) => urgencyOf(o) === "late").length,
			stale: rows.filter((o) => urgencyOf(o) === "stale").length,
		};
	}, [shown]);

	if (!s) return <div className="p-10 text-center text-sm text-slate-400">{__("Loading…")}</div>;

	return (
		/* `pt-3` matches the POS shell so the two screens start at the same height under
		   the Desk header — the toolbar was butting straight up against it. The 14px it
		   costs comes off the height, not out of the bottom of the columns. */
		<div
			className="rms-orders-board flex flex-col pt-3"
			style={{ height: "calc(100vh - 94px)" }}
		>
			{/* Toolbar in three tracks: outlet (left), the type filter as one segmented
			    control inside a tray (centre), Back-to-POS (right). Before, the filter
			    pills floated bare at the same weight as the column headers, and the
			    eye had no way to rank them. */}
			<div className="mb-3 flex flex-wrap items-center gap-3">
				{s.outlets.length > 1 && (
					<div className="relative shrink-0">
						<select
							data-fieldname="outlet"
							className="rms-outlet-picker h-9 rounded-xl border border-slate-200 bg-white pl-3 pr-9 text-sm font-semibold text-slate-700 outline-none transition hover:border-slate-300 focus:border-teal-500"
							style={{ appearance: "none", WebkitAppearance: "none" }}
							value={s.outlet || ""}
							onChange={(e) => controller.set_outlet(e.target.value)}
						>
							{s.outlets.map((o) => (
								<option key={o.name} value={o.name}>
									{o.outlet_name || o.name}
								</option>
							))}
						</select>
						<span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-slate-400">
							<svg width="12" height="12" viewBox="0 0 16 16" fill="none">
								<path
									d="M4 6l4 4 4-4"
									stroke="currentColor"
									strokeWidth="1.75"
									strokeLinecap="round"
									strokeLinejoin="round"
								/>
							</svg>
						</span>
					</div>
				)}

				<div className="flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white p-1 shadow-sm">
					{[[null, __("All"), orders.length]]
						.concat(TYPES.map((t) => [t, __(t), counts[t] || 0]))
						.map(([value, label, n]) => (
							<button
								key={label}
								type="button"
								onClick={() => setType(value)}
								className={`rounded-lg px-3 py-1.5 text-sm font-medium transition ${
									type === value
										? "bg-teal-600 text-white shadow-sm"
										: "text-slate-500 hover:bg-slate-100 hover:text-slate-700"
								}`}
							>
								{label}
								<span
									className={`ml-1.5 tabular-nums ${
										type === value ? "opacity-80" : "opacity-60"
									}`}
								>
									{n}
								</span>
							</button>
						))}
				</div>

				<div className="ml-auto flex items-center gap-3">
					<span className="hidden text-xs font-medium text-slate-400 sm:inline">
						{__("Refreshes every 15 s")}
					</span>
					<button
						type="button"
						onClick={() => frappe.set_route("rms-pos")}
						className="h-9 rounded-xl bg-teal-600 px-4 text-sm font-semibold text-white transition hover:bg-teal-700"
					>
						{__("Back to POS")}
					</button>
				</div>
			</div>

			{shown.length > 0 && (
				<div className="mb-3 flex shrink-0 flex-wrap items-stretch gap-2 rounded-lg border border-slate-200 bg-slate-50 px-[10px] py-[10px]">
					<BoardMetric label={__("Active")} value={summary.active} tone="teal" />
					<BoardMetric label={__("Kitchen")} value={summary.kitchen} tone="amber" />
					<BoardMetric label={__("Payment")} value={summary.payment} tone="teal" />
					<BoardMetric label={__("Approval")} value={summary.approval} tone="violet" />
					<BoardMetric label={__("Late")} value={summary.late} tone={summary.late ? "rose" : "slate"} />
					{summary.stale > 0 && (
						<BoardMetric label={__("Stale")} value={summary.stale} tone="slate" />
					)}
				</div>
			)}

			{!orders.length ? (
				<div className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-slate-200 bg-white text-sm text-slate-400">
					{__("Nothing in progress at this outlet.")}
				</div>
			) : (
				<div className="flex min-h-0 flex-1 gap-4">
					{COLUMNS.map(([status, label]) => (
						<Column
							key={status}
							status={status}
							label={label}
							orders={shown.filter((o) => o.status === status)}
							onOpen={(name) => controller.open_order(name)}
							onPay={(name) => controller.pay_order(name)}
							onSplit={(name) => controller.split_order(name)}
							onAdd={(name) => controller.add_to_order(name)}
							onAccept={(name) => controller.accept_order(name)}
							onReject={(name) => controller.reject_order(name)}
						/>
					))}
				</div>
			)}
		</div>
	);
}

export function mountOrders(node, controller) {
	const root = createRoot(node);
	root.render(<Board controller={controller} />);
	return () => root.unmount();
}

frappe.provide("rms.orders_ui");
rms.orders_ui.mountOrders = mountOrders;
