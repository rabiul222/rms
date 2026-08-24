/**
 * POS terminal, in React.
 *
 * Same arrangement as the floor plan: bundled by Frappe's own esbuild (it globs
 * `*.bundle.jsx` out of `public/`), so there is no second toolchain and nothing loads
 * from a CDN — a terminal on a restaurant LAN has to keep taking orders when the
 * uplink drops.
 *
 * The split of responsibilities is deliberate and worth stating, because it is what
 * keeps this file from growing into a second application:
 *
 *   The Desk controller (rms_pos.js) owns everything with a consequence — the cart,
 *   the shift, the offline outbox, idempotency keys, and every dialog (payment,
 *   modifiers, table picker, guest). React owns the screen. Nothing here calls the
 *   server, and nothing here decides whether a sale is valid.
 *
 * So React is free to be rewritten without putting a single posted invoice at risk,
 * which is the only reason redesigning the busiest screen in the product is a safe
 * thing to do at all.
 *
 * Class names beginning `rms-` on these elements are semantic hooks, not styling —
 * the browser suite drives the till through them. Tailwind does the styling. Renaming
 * one is a test change, not a cosmetic one.
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";

/* ---------------------------------------------------------------- primitives -- */

const money = (v) => format_currency(v || 0);

/** Two-letter stand-in for a missing photo.
 *
 * Most menus are catalogued long before anyone gets round to photographing them, and a
 * grid of identical grey placeholders is unreadable at service speed. Initials at least
 * differ per item, so the grid keeps its shape as a scanning aid. */
function Initials({ text, className = "" }) {
	return (
		<div
			className={`flex items-center justify-center bg-slate-100 font-semibold text-slate-400 ${className}`}
		>
			{String(text || "?")
				.slice(0, 2)
				.toUpperCase()}
		</div>
	);
}

/** Inline quantity control, sized for a thumb.
 *
 * On the tile rather than in the order panel because that is where the decision is
 * made: a cashier correcting "two, not three" should not have to find the line in a
 * list on the far side of the screen. `stopPropagation` matters — the tile itself is
 * an add button, so without it every `−` would also add one. */
function Stepper({ qty, onAdd, onSub, size = "sm" }) {
	const dim = size === "sm" ? "h-7 w-7" : "h-9 w-9";
	const press = (fn) => (e) => {
		e.stopPropagation();
		fn();
	};
	// `inline-flex` + `items-center justify-center`, never line-height. A glyph in a
	// fixed-size circle sits on its baseline, and "−" (U+2212) and "+" do not share
	// one — so any leading that centres the plus leaves the minus riding high.
	const face =
		"inline-flex items-center justify-center rounded-full text-base leading-none transition";
	return (
		<div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
			<button
				type="button"
				className={`rms-qty-down ${face} ${dim} border border-slate-200 bg-white pb-px text-slate-500 hover:border-slate-300 hover:text-slate-700 disabled:opacity-40`}
				disabled={!qty}
				onClick={press(onSub)}
				aria-label={__("Decrease")}
			>
				&minus;
			</button>
			<span className="rms-line-qty w-5 text-center text-sm font-semibold tabular-nums text-slate-700">
				{qty || 0}
			</span>
			<button
				type="button"
				className={`rms-qty-up ${face} ${dim} bg-teal-600 text-white hover:bg-teal-700`}
				onClick={press(onAdd)}
				aria-label={__("Increase")}
			>
				+
			</button>
		</div>
	);
}

/* --------------------------------------------------------------------- menu -- */

function ItemCard({ item, qty, onAdd, onSub }) {
	const selected = qty > 0;
	return (
		<div
			className={`rms-item-card group flex cursor-pointer flex-col overflow-hidden rounded-xl border transition ${
				selected
					? "border-teal-500 bg-teal-50/60 shadow-sm ring-1 ring-teal-500/20"
					: "border-slate-200 bg-white hover:border-slate-300 hover:shadow-sm"
			}`}
			data-item={item.item_code}
			onClick={onAdd}
		>
			<div className="flex h-28 items-center justify-center bg-slate-50 p-3">
				{item.image ? (
					<img
						src={item.image}
						alt=""
						className="h-full w-full rounded-full object-cover"
						style={{ maxWidth: "7rem" }}
					/>
				) : (
					<Initials
						text={item.item_name || item.item_code}
						className="h-20 w-20 rounded-full text-xl"
					/>
				)}
			</div>
			<div className="flex flex-1 flex-col gap-0.5 px-3 pb-2.5 pt-2">
				<span className="truncate text-[11px] uppercase tracking-wide text-slate-400">
					{item.item_group || " "}
				</span>
				<span
					className="truncate text-sm font-semibold text-slate-800"
					title={item.item_name}
				>
					{item.item_name || item.item_code}
				</span>
				<div className="mt-1.5 flex items-center justify-between">
					<span className="text-sm font-bold text-slate-900">{money(item.rate)}</span>
					<Stepper qty={qty} onAdd={onAdd} onSub={onSub} />
				</div>
			</div>
		</div>
	);
}

/* -------------------------------------------------------------- order panel -- */

/* The tender tiles used to live here, above the action row. They are now the first
   thing in the payment dialog (`open_payment_dialog`): picking a mode is part of
   taking the money, not part of building the order, and on the panel they were a
   decision the cashier had to make twice. */

/* The lines already with the kitchen, while a second round is being added.
   Read-only and deliberately muted: the one mistake this screen invites is treating a line
   that has already been cooked as though it were still editable. Struck-through prices
   would be worse — these are on the bill, they are simply not this round. */
function SentLines({ adding }) {
	if (!adding || !adding.sent_lines.length) return null;

	return (
		<div className="rms-sent-lines border-b border-slate-100 bg-slate-50/60 px-4 py-2.5">
			<div className="mb-1.5 flex items-baseline justify-between">
				<span className="text-xs font-semibold uppercase tracking-wide text-slate-400">
					{__("Already sent")}
				</span>
				<span className="text-xs font-semibold tabular-nums text-slate-500">
					{money(adding.sent_total)}
				</span>
			</div>
			{adding.sent_lines.map((row) => (
				<div key={row.name} className="flex items-baseline justify-between gap-2 py-0.5">
					<span className="min-w-0 truncate text-xs text-slate-500">
						<span className="mr-1.5 font-semibold tabular-nums">{row.qty}x</span>
						{row.item_name || row.item_code}
					</span>
					<span className="shrink-0 text-xs tabular-nums text-slate-400">
						{money(row.net_amount)}
					</span>
				</div>
			))}
		</div>
	);
}

function OrderPanel({ s, c }) {
	const count = s.cart.reduce((n, l) => n + l.qty, 0);
	const adding = s.adding_to || null;

	return (
		<div className="rms-pos-right flex h-full min-h-0 flex-col rounded-2xl border border-slate-200 bg-white">
			{/* ---- extending an open bill ----
			    A banner rather than a subtler cue: everything below behaves differently
			    while this is on screen, and a cashier who misses it adds a round to the
			    wrong table. */}
			{adding && (
				<div className="rms-adding-banner flex items-center justify-between gap-2 rounded-t-2xl border-b border-teal-200 bg-teal-50 px-4 py-2.5">
					<div className="min-w-0">
						<div className="truncate text-xs font-bold uppercase tracking-wide text-teal-700">
							{__("Adding to bill")}
						</div>
						<div className="truncate text-sm font-semibold text-teal-900">
							{adding.name}
							{adding.table_label ? ` · ${adding.table_label}` : ""}
						</div>
					</div>
					<button
						type="button"
						className="rms-cancel-adding shrink-0 rounded-lg border border-teal-300 px-2.5 py-1.5 text-xs font-semibold text-teal-700 hover:bg-teal-100"
						onClick={() => c.cancel_add_to_order()}
					>
						{__("Cancel")}
					</button>
				</div>
			)}

			{/* ---- who this order belongs to ---- */}
			<div className="border-b border-slate-100 px-4 py-3">
				<div className="flex items-start justify-between gap-2">
					<div className="min-w-0">
						<div className="truncate text-base font-bold text-slate-900">
							{s.order_type === "Dine-In"
								? s.table
									? s.table_label
									: __("No table yet")
								: __(s.order_type)}
						</div>
						{/* The table and the guest belong to the bill once one is being
						    extended, so neither is offered as a choice here. */}
						<button
							type="button"
							className="rms-pick-guest mt-0.5 truncate text-sm text-slate-400 hover:text-slate-600 disabled:hover:text-slate-400"
							disabled={!!adding}
							onClick={() => c.open_guest_dialog()}
						>
							{s.customer || __("Walk-in guest")}
						</button>
						{s.loyalty && s.loyalty.enrolled ? (
							<span className="rms-loyalty-chip ml-2 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-700">
								{s.loyalty.loyalty_points} {__("pts")}
							</span>
						) : null}
					</div>
					<div className="flex shrink-0 items-center gap-1">
						{s.order_type === "Dine-In" && !adding && (
							<button
								type="button"
								className="rms-pick-table rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:border-slate-300"
								onClick={() => c.open_table_picker()}
							>
								{s.table ? __("Change") : __("Select Table")}
							</button>
						)}
						<button
							type="button"
							className="rms-clear-cart rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-500 hover:border-rose-200 hover:text-rose-600 disabled:opacity-40"
							disabled={!s.cart.length}
							onClick={() => c.clear_cart()}
						>
							{__("Clear")}
						</button>
					</div>
				</div>
			</div>

			<SentLines adding={adding} />

			{/* ---- the order itself ---- */}
			<div className="flex items-center justify-between px-4 pb-1 pt-3">
				<span className="text-sm font-semibold text-slate-700">
					{adding ? __("This round") : __("Ordered Items")}
				</span>
				<span className="text-sm tabular-nums text-slate-400">
					{String(count).padStart(2, "0")}
				</span>
			</div>

			<div className="rms-cart-lines min-h-0 flex-1 overflow-y-auto px-4 pb-2">
				{!s.cart.length ? (
					<div className="py-10 text-center text-sm text-slate-400">
						{adding ? __("Pick what to add to this bill.") : __("Cart is empty.")}
					</div>
				) : (
					s.cart.map((line, idx) => (
						<div
							key={idx}
							data-idx={idx}
							className="rms-cart-line group -mx-2 cursor-pointer rounded-lg px-2 py-2 hover:bg-slate-50"
							onClick={() => c.open_line_dialog(idx)}
						>
							<div className="flex items-start justify-between gap-2">
								<div className="min-w-0 text-sm">
									<span className="mr-1.5 font-semibold tabular-nums text-slate-500">
										{line.qty}x
									</span>
									<span className="font-medium text-slate-800">
										{line.item_name}
									</span>
									{line.course && line.course !== "Main Course" && (
										<span className="ml-1.5 rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-500">
											{__(line.course)}
										</span>
									)}
									{(line.modifiers || []).map((m, i) => (
										<div key={i} className="text-xs text-slate-400">
											+ {m.modifier_name || m.modifier_item} (
											{money(m.rate * m.qty)})
										</div>
									))}
									{line.special_instructions && (
										<div className="text-xs italic text-amber-600">
											{line.special_instructions}
										</div>
									)}
								</div>
								<span className="shrink-0 text-sm font-semibold tabular-nums text-slate-900">
									{money(c.line_total(line))}
								</span>
							</div>
							{/* Always visible, never hover-revealed. A till is a touch screen:
							    there is no hover, so a control that appears on it appears never. */}
							<div className="mt-1 flex items-center justify-between">
								<Stepper
									qty={line.qty}
									onAdd={() => c.change_qty(idx, 1)}
									onSub={() => c.change_qty(idx, -1)}
								/>
								<button
									type="button"
									className="rms-line-remove rounded px-2 py-0.5 text-sm text-slate-400 hover:bg-rose-50 hover:text-rose-600"
									onClick={(e) => {
										e.stopPropagation();
										c.remove_line(idx);
									}}
									aria-label={__("Remove")}
								>
									×
								</button>
							</div>
						</div>
					))
				)}
			</div>

			{/* ---- money ----
			    No tinted box and no accent bar on the total: the figure is already the
			    largest thing in the panel, and a coloured slab beside it competes with
			    the one control that is supposed to pull the eye, the Pay button. A rule
			    above the line does the same separating work silently. */}
			<div className="rms-cart-totals border-t border-slate-100 px-4 py-3">
				<div className="rms-total-row flex items-baseline justify-between py-0.5 text-sm">
					<span className="text-slate-500">{__("Subtotal")}</span>
					<span className="font-medium tabular-nums text-slate-700">{money(s.net)}</span>
				</div>
				{!!s.service && (
					<div className="rms-total-row flex items-baseline justify-between py-0.5 text-sm">
						<span className="text-slate-500">{__("Service Charge")}</span>
						<span className="font-medium tabular-nums text-slate-700">
							{money(s.service)}
						</span>
					</div>
				)}
				<div className="rms-total-row rms-grand mt-2.5 flex items-baseline justify-between border-t border-slate-200 pt-2.5">
					<span className="text-sm font-semibold text-slate-600">
						{adding ? __("This round") : __("Total Payable")}
					</span>
					<b className="text-2xl font-bold tracking-tight tabular-nums text-slate-900">
						{money(s.net + s.service)}
					</b>
				</div>
				{/* What the table will actually owe, so the cashier is never reading the
				    round's figure as though it were the bill. */}
				{adding && (
					<div className="rms-bill-total mt-1 flex items-baseline justify-between text-sm">
						<span className="text-slate-500">{__("Bill after this round")}</span>
						<span className="font-semibold tabular-nums text-slate-700">
							{money(adding.sent_total + s.net + s.service)}
						</span>
					</div>
				)}
				{/* Tax is deliberately absent, not forgotten: it comes off the Sales Invoice
				    template at submit, so any figure shown here would be a guess a guest
				    could be charged against. */}
				<div className="rms-total-note mt-1 text-xs text-slate-400">
					{__("Tax is applied on the invoice.")}
				</div>
			</div>

			<div className="rms-cart-actions flex gap-2 border-t border-slate-100 p-3">
				<button
					type="button"
					className="rms-send-kitchen flex-1 rounded-xl border border-slate-200 px-4 py-3 text-sm font-semibold text-slate-600 transition hover:border-slate-300 disabled:opacity-40"
					disabled={!s.can_submit}
					onClick={() => c.send_to_kitchen()}
				>
					{adding ? __("Send Round") : __("Send to Kitchen")}
				</button>
				<button
					type="button"
					className="rms-pay flex-1 rounded-xl bg-teal-600 px-4 py-3 text-sm font-semibold text-white transition hover:bg-teal-700 disabled:opacity-40"
					// While extending a bill, Pay settles the whole thing and works with an
					// empty round — the guest may simply be ready to pay for what they had.
					disabled={adding ? false : !s.can_submit}
					onClick={() => c.open_payment_dialog()}
				>
					{adding ? __("Pay Bill") : __("Pay")}
				</button>
			</div>
		</div>
	);
}

/* --------------------------------------------------------------------- shell -- */

const ORDER_TYPES = ["Dine-In", "Takeaway", "Counter", "Delivery"];

/** A native <select> that does not look like a Desk form field.
 *
 * Native on purpose. On a touch screen the OS draws a full-height list a finger can hit,
 * which no div-and-popover reimplementation manages as well, and `select[data-fieldname]`
 * is how the browser suite drives every picker on every page.
 *
 * The chevron is a sibling span and `appearance` is set inline rather than through
 * Tailwind's `appearance-none`. Both deliberate: a stylesheet that is stale or failed to
 * compile then cannot leave the native arrow showing beside ours, which is exactly the
 * doubled chevron this screen shipped with once already.
 *
 * `wrap` sizes the control, `className` skins it — the two on this screen look nothing
 * alike (one is a title, one is a field) and the shared part is the plumbing.
 */
function Select({ wrap = "", className = "", value, onChange, children, ...rest }) {
	return (
		<div className={`relative ${wrap}`}>
			<select
				className={`cursor-pointer truncate outline-none transition ${className}`}
				style={{ appearance: "none", WebkitAppearance: "none" }}
				value={value}
				onChange={onChange}
				{...rest}
			>
				{children}
			</select>
			<span className="pointer-events-none absolute inset-y-0 right-2.5 flex items-center text-slate-400">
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
	);
}

/** The outlet, at title weight instead of as a form field.
 *
 * A bordered select in a row of bordered controls is what made this read as bolted on,
 * and boxing it was the wrong repair — an outlet is not a per-order choice. Most
 * terminals have exactly one and never change it in the machine's life. So it is the
 * screen's title, and the chevron is the affordance that says it can be changed.
 */
function OutletTitle({ outlets, value, onPick }) {
	const current = outlets.find((o) => o.name === value);
	const label = current ? current.outlet_name || current.name : __("RMS POS");

	if (outlets.length < 2) {
		return (
			<div className="rms-outlet-name truncate text-base font-bold text-slate-900">
				{label}
			</div>
		);
	}

	return (
		<Select
			// `-ml-2` cancels the select's own padding so the title starts flush with the
			// menu card below it rather than two pixels adrift of everything else.
			wrap="-ml-2 min-w-0 shrink-0"
			className="rms-outlet-picker h-9 max-w-[16rem] rounded-lg bg-transparent pl-2 pr-8 text-base font-bold text-slate-900 hover:bg-slate-100"
			data-fieldname="outlet"
			value={value || ""}
			onChange={(e) => onPick(e.target.value)}
		>
			{outlets.map((o) => (
				<option key={o.name} value={o.name}>
					{o.outlet_name || o.name}
				</option>
			))}
		</Select>
	);
}

function POS({ controller }) {
	const [s, setState] = useState(null);
	const [group, setGroup] = useState(null);
	const [term, setTerm] = useState("");
	const searchRef = useRef(null);

	// The controller owns loading and mutation; it pushes a snapshot whenever anything
	// it owns changes. React never reaches back into its internals for state.
	useEffect(() => {
		controller.onState = (next) => setState(next);
		controller.push_state();
		return () => {
			controller.onState = null;
		};
	}, [controller]);

	const items = s ? s.data.items || [] : [];

	// Counts are of the *whole* catalogue, not the current search: a category badge
	// that shrinks as you type is reporting on the search box, not the menu.
	const counts = useMemo(() => {
		const by = {};
		items.forEach((i) => {
			by[i.item_group] = (by[i.item_group] || 0) + 1;
		});
		return by;
	}, [items]);

	const shown = useMemo(() => {
		const t = term.toLowerCase();
		return items.filter((i) => {
			if (group && i.item_group !== group) return false;
			if (!t) return true;
			return (
				(i.item_name || "").toLowerCase().includes(t) ||
				(i.item_code || "").toLowerCase().includes(t)
			);
		});
	}, [items, group, term]);

	// Quantity shown on a tile is the total across every line for that item, including
	// lines carrying modifiers. Anything narrower makes the badge lie about what the
	// guest is being charged for.
	const qtyByItem = useMemo(() => {
		const by = {};
		(s ? s.cart : []).forEach((l) => {
			by[l.item_code] = (by[l.item_code] || 0) + l.qty;
		});
		return by;
	}, [s]);

	// Outlets do not share item groups. Switching outlet while a category is selected
	// used to leave the filter pointing at a group the new menu has never heard of, and
	// the grid came up empty — which reads as "this outlet has no menu", not as a stale
	// filter, because the control showing the stale value is a filter nobody looked at.
	const allGroups = s ? s.data.item_groups || [] : [];
	useEffect(() => {
		if (group && !allGroups.some((g) => g.name === group)) setGroup(null);
	}, [allGroups, group]);

	if (!s) {
		return <div className="p-10 text-center text-sm text-slate-400">{__("Loading…")}</div>;
	}

	const groups = allGroups;

	return (
		<div
			// `px-[15px]` is not a magic number: it is the padding on Frappe's own
			// `.page-head .container`, so the outlet title lands under the breadcrumb and
			// the order-type control ends level with the Close Shift button. Without it
			// our content sat 15px to the left of the header it hangs beneath — a
			// misalignment the eye reads as the page being slightly broken.
			//
			// `pt-3` is the matching fix vertically: React hides Frappe's `.page-form`, so
			// with no padding the first control butts straight against the header's bottom
			// border with nothing between them.
			className="rms-pos-shell flex flex-col gap-3 px-[15px] pt-3"
			// Measured, not guessed: the page head is 49px and React hides Frappe's
			// `.page-form`, so 64px leaves the shell ending 15px above the fold — the same
			// gap it keeps at the sides. Anything larger is dead space under the order
			// panel; anything smaller and the panel's footer buttons fall off the screen.
			// `pt-3` above comes out of this box, not on top of it, so it is not added here.
			style={{
				height: "calc(100vh - 64px)",
				// Belt-and-braces: on Frappe builds whose `.page-head` is 50px rather
				// than 49, the shell ended 14px above the fold. A 1px bottom pad is
				// invisible and removes the magic-number dependency.
				paddingBottom: 1,
			}}
		>
			{/* ---- context band ----------------------------------------------------
			    What this terminal is doing right now: which outlet, what kind of order,
			    and what else is running. Nothing in it filters the menu.

			    That distinction is the whole repair. The outlet select, the order-type
			    control and the category chips were three bordered pill-rows stacked in a
			    90px band, all the same weight, so the eye had no way to rank them — and
			    two of them are *filters* while the third is a property of the sale. They
			    now sit in different places, at different weights, drawn in different
			    shapes: context here at title weight and unboxed, filters below inside
			    the menu card.

			    Full width rather than over the menu only, so the order-type control ends
			    flush right, directly above the order panel it configures. */}
			<div className="rms-pos-toolbar flex shrink-0 items-center gap-3">
				<OutletTitle
					outlets={s.outlets}
					value={s.outlet_name}
					onPick={(v) => controller.select_outlet(v)}
				/>

				<div className="ml-auto flex shrink-0 items-center gap-2">
					{/* The order strip that used to live here is a page of its own now.
					    What is left is the part worth interrupting someone mid-order for:
					    how much is running, and how much of it is going cold. The ready
					    and offline chips keep a fill because they are alerts; the active
					    count does not, because it is just a number. */}
					{/* Filled, and first in the row. A guest order waiting on approval is
					    food nobody has started cooking, and unlike everything else here it
					    got there without a member of staff doing anything — so it is the
					    one count that is an interruption rather than a status. */}
					{s.pending_qr_count > 0 && (
						<button
							type="button"
							onClick={() => controller.open_orders_board()}
							className="rms-pending-qr-chip h-9 rounded-lg bg-violet-100 px-3 text-sm font-semibold text-violet-800 transition hover:bg-violet-200"
						>
							{__("{0} to approve", [s.pending_qr_count])}
						</button>
					)}
					{s.ready_count > 0 && (
						<button
							type="button"
							onClick={() => controller.open_orders_board()}
							className="rms-ready-chip h-9 rounded-lg bg-emerald-100 px-3 text-sm font-semibold text-emerald-800 transition hover:bg-emerald-200"
						>
							{__("{0} ready", [s.ready_count])}
						</button>
					)}
					{s.active_count > 0 && (
						<button
							type="button"
							onClick={() => controller.open_orders_board()}
							className="rms-active-chip h-9 rounded-lg px-3 text-sm font-medium text-slate-500 transition hover:bg-slate-100 hover:text-slate-800"
						>
							{__("{0} active", [s.active_count])}
						</button>
					)}
					{s.net_chip && (
						<button
							type="button"
							title={s.net_chip.title}
							className={`rms-net-chip h-9 rounded-lg px-3 text-xs font-semibold ${
								s.net_chip.offline
									? "bg-rose-50 text-rose-700"
									: "bg-amber-50 text-amber-700"
							}`}
							onClick={() => controller.flush_outbox({ manual: true })}
						>
							{s.net_chip.label}
						</button>
					)}

					<div className="rms-order-types flex h-9 items-center gap-1 rounded-xl bg-slate-100 p-1">
						{ORDER_TYPES.map((t) => (
							<button
								key={t}
								type="button"
								data-type={t}
								className={`rms-order-type h-7 rounded-lg px-3 text-sm font-medium transition ${
									t === s.order_type
										? "bg-white text-teal-700 shadow-sm"
										: "text-slate-500 hover:text-slate-700"
								}`}
								onClick={() => controller.set_order_type(t)}
							>
								{__(t)}
							</button>
						))}
					</div>
				</div>
			</div>

			<div className="flex min-h-0 flex-1 gap-4">
				{/* The menu is a card, the same card the order panel already was. Left
				    naked on the page background it had nothing holding it together, so
				    its header controls read as loose parts scattered above a grid rather
				    than as one object with a header — while the panel beside it was
				    visibly designed. Two matching cards is the arrangement the screen
				    was always describing. */}
				<div className="rms-pos-left flex min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white">
					{/* ---- menu header: what to show, and how to find it ---- */}
					<div className="flex shrink-0 items-center gap-2 border-b border-slate-100 px-3 py-2.5">
						{/* The category picker is a select rather than a strip of tabs.
						    Tabs put every group on screen at once, but they are only
						    honest while they fit: past five or six item groups the row
						    starts scrolling sideways and the ones off the right edge are
						    invisible, so the control silently becomes worse the bigger the
						    menu gets. A select is the same size at four groups and forty,
						    and matches the outlet picker above it.

						    Counts ride in the option text. They are the reason a cashier
						    opens this at all — an empty group means the outlet's price
						    list never got that section, and that is worth seeing before
						    tapping through to a blank grid. */}
						<Select
							wrap="w-60 shrink-0"
							className="rms-group-select h-9 w-full rounded-lg border border-transparent bg-slate-100 pl-3 pr-8 text-sm font-medium text-slate-700 focus:border-teal-500 focus:bg-white"
							data-fieldname="item_group"
							value={group || ""}
							onChange={(e) => setGroup(e.target.value || null)}
						>
							<option value="">
								{__("All Menu")} ({items.length})
							</option>
							{groups.map((g) => (
								<option key={g.name} value={g.name}>
									{g.name} ({counts[g.name] || 0})
								</option>
							))}
						</Select>

						{/* Fixed width, not `flex-1`. At `flex-1` this grew into an 800px
						    empty trough that dominated the row while being the least-used
						    control on it — a cashier picks a category, and types only when
						    that fails. */}
						<div className="relative w-64 shrink-0">
							<span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-slate-400">
								<svg width="15" height="15" viewBox="0 0 16 16" fill="none">
									<circle
										cx="7"
										cy="7"
										r="4.5"
										stroke="currentColor"
										strokeWidth="1.6"
									/>
									<path
										d="M10.5 10.5L14 14"
										stroke="currentColor"
										strokeWidth="1.6"
										strokeLinecap="round"
									/>
								</svg>
							</span>
							<input
								ref={searchRef}
								type="text"
								className="rms-item-search h-9 w-full rounded-lg border border-transparent bg-slate-100 pl-9 pr-3 text-sm outline-none transition placeholder:text-slate-400 focus:border-teal-500 focus:bg-white"
								placeholder={__("Search menu…")}
								value={term}
								onChange={(e) => setTerm(e.target.value)}
							/>
						</div>

						{/* What the two controls beside it actually produced. With the
						    per-category counts now folded into the select's options, this
						    is the only place the search reports on itself. */}
						<span className="rms-shown-count ml-auto shrink-0 text-sm tabular-nums text-slate-400">
							{shown.length} {shown.length === 1 ? __("item") : __("items")}
						</span>
					</div>

					{/* ---- the menu ---- */}
					<div className="rms-item-grid min-h-0 flex-1 overflow-y-auto p-3">
						{!shown.length ? (
							<div className="py-16 text-center text-sm text-slate-400">
								{__("No items match.")}
							</div>
						) : (
							<div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-4">
								{shown.map((i) => (
									<ItemCard
										key={i.item_code}
										item={i}
										qty={qtyByItem[i.item_code] || 0}
										onAdd={() => controller.add_to_cart(i.item_code)}
										onSub={() => controller.decrement_item(i.item_code)}
									/>
								))}
							</div>
						)}
					</div>
				</div>

				<div className="w-[23rem] shrink-0">
					<OrderPanel s={s} c={controller} />
				</div>
			</div>
		</div>
	);
}

/** Mount into a node the Desk page owns. Returns an unmount so the page tears the tree
 *  down on navigation instead of leaking a root per visit. */
export function mountPos(node, controller) {
	const root = createRoot(node);
	root.render(<POS controller={controller} />);
	return () => root.unmount();
}

// esbuild bundles this as an IIFE, so hang the entry point somewhere the Desk page can
// reach it. `frappe.provide` is the framework's own idiom for this.
frappe.provide("rms.pos_ui");
rms.pos_ui.mountPos = mountPos;
