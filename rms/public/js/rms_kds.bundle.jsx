/**
 * Kitchen Display System, in React.
 *
 * Bundled by Frappe's own esbuild, same arrangement as the floor plan and POS: no
 * CDN, nothing that breaks when the LAN drops the uplink. The Desk controller
 * (`rms_kds.js`) keeps owning outlet selection, polling, realtime and printing —
 * this file owns the picture.
 *
 * A kitchen display is wall-mounted and read from 2-3 metres, often at a glance
 * while carrying something. The layout follows the conventions cooks already know
 * from Toast/Square KDS units: a ticket grid, one big clock per ticket, one big
 * action per ticket.
 *
 * Design notes (rms-design pass):
 *   1. Urgency is a three-step treatment, not a border hint: each ticket gets a
 *      coloured header band (fresh → amber → critical rose), a thicker accent bar
 *      on its leading edge, and at critical the clock pulses. The old renderer
 *      recoloured an 8px border and hoped a cook noticed.
 *   2. One advance action per ticket. Queued shows "Start Cooking", Preparing
 *      shows "Mark Ready", Ready shows "Bump". A card that offers Start *and*
 *      Ready *and* Bump simultaneously is a mis-tap waiting to happen at elbow
 *      height.
 *   3. Quantities sit in a fixed-width left rail so `2×` aligns down the ticket —
 *      a cook scans quantities, not sentences.
 *   4. Special instructions render as a rose pill with an alert icon. Allergy and
 *      prep notes are the thing a cook must not miss, and italic amber text was
 *      the same weight as a modifier.
 *   5. Station selection is a segmented control with live counts; the connection
 *      chip (Live / Polling / Offline) and the 86 manager sit fixed on the right
 *      instead of being appended into the scrollable chip row.
 */

import React, { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";

/* ------------------------------------------------------------------- helpers -- */

//: Elapsed-time thresholds in seconds. Beyond WARN_AFTER the card goes amber;
//: beyond LATE_AFTER it goes critical. After STALE_AFTER it becomes a calm
//: recovery-state ticket instead of painting the whole board red forever.
const WARN_AFTER = 5 * 60;
const LATE_AFTER = 10 * 60;
const STALE_AFTER = 60 * 60;

//: The single legal advance per status. Anything not listed is a state the cook
//: cannot move from on this screen, so no button is drawn for it.
const NEXT = {
	Queued: { label: __("Start Cooking"), next: "Preparing", cls: "bg-amber-500 hover:bg-amber-600" },
	Preparing: { label: __("Mark Ready"), next: "Ready", cls: "bg-orange-500 hover:bg-orange-600" },
	Ready: { label: __("Bump"), next: "Bumped", cls: "bg-emerald-600 hover:bg-emerald-700" },
};

const STATUS_TONE = {
	Queued: { chip: "bg-amber-50 text-amber-800 ring-amber-200", bar: "#d97706" },
	Preparing: { chip: "bg-orange-50 text-orange-800 ring-orange-200", bar: "#ea580c" },
	Ready: { chip: "bg-emerald-50 text-emerald-800 ring-emerald-200", bar: "#0d9488" },
	Bumped: { chip: "bg-slate-100 text-slate-500", bar: "#94a3b8" },
};

const URGENCY_TONE = {
	fresh: {
		card: "border-slate-200",
		header: "#f8fafc",
		clock: "text-slate-700",
		chip: null,
		label: null,
		pulse: false,
	},
	warn: {
		card: "border-amber-200 ring-1 ring-amber-100",
		header: "rgba(245, 158, 11, 0.08)",
		clock: "text-amber-700",
		chip: "bg-amber-100 text-amber-800 ring-amber-200",
		label: __("Aging"),
		pulse: false,
	},
	critical: {
		card: "border-rose-200 ring-1 ring-rose-100",
		header: "rgba(244, 63, 94, 0.08)",
		clock: "text-rose-700",
		chip: "bg-rose-100 text-rose-800 ring-rose-200",
		label: __("Late"),
		pulse: true,
	},
	stale: {
		card: "border-slate-300 ring-1 ring-slate-200",
		header: "#f8fafc",
		clock: "text-slate-500",
		chip: "bg-slate-100 text-slate-700 ring-slate-200",
		label: __("Stale"),
		pulse: false,
	},
};

/* MM:SS under the hour. After that, use kitchen-readable elapsed units instead of
   unbounded clock text like 166:28:57, which visually overwhelms every ticket. */
const formatTime = (s) => {
	if (s >= STALE_AFTER) {
		const hours = Math.floor(s / 3600);
		if (hours >= 100) return "99h+";
		const minutes = Math.floor((s % 3600) / 60);
		return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
	}
	const mins = Math.floor(s / 60);
	const secs = String(s % 60).padStart(2, "0");
	if (mins < 60) return `${mins}:${secs}`;
	return `${Math.floor(mins / 60)}:${String(mins % 60).padStart(2, "0")}:${secs}`;
};

const urgencyOf = (elapsed) =>
	elapsed >= STALE_AFTER
		? "stale"
		: elapsed >= LATE_AFTER
		? "critical"
		: elapsed >= WARN_AFTER
		? "warn"
		: "fresh";

const elapsedOf = (ticket, now) =>
	ticket.fired_at
		? Math.max(0, Math.round((now - new Date(ticket.fired_at).getTime()) / 1000))
		: ticket.elapsed_seconds || 0;

function BoardMetric({ label, value, tone = "slate" }) {
	const toneClass = {
		teal: "text-teal-700",
		amber: "text-amber-700",
		rose: "text-rose-700",
		slate: "text-slate-700",
	}[tone];

	return (
		<div className="min-w-[112px] rounded-lg border border-slate-200 bg-white px-[14px] py-[9px]">
			<div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">{label}</div>
			<div className={`mt-1 text-2xl font-bold tabular-nums ${toneClass}`}>{value}</div>
		</div>
	);
}

/* --------------------------------------------------------------------- ticket -- */

function Ticket({ ticket, now, onAdvance, onPrint }) {
	const elapsed = elapsedOf(ticket, now);
	const urgency = urgencyOf(elapsed);
	const urgencyTone = URGENCY_TONE[urgency];
	const tone = STATUS_TONE[ticket.status] || STATUS_TONE.Queued;
	const next = NEXT[ticket.status];
	const items = ticket.items || [];

	return (
		<div
			className={`rms-ticket flex min-h-[268px] flex-col overflow-hidden rounded-lg border bg-white shadow-sm transition ${urgencyTone.card}`}
			style={{ borderLeftWidth: 6, borderLeftColor: tone.bar }}
			data-ticket={ticket.name}
			data-status={ticket.status}
			data-urgency={urgency}
		>
			{/* Header band. Table, order, status chip and clock share one tinted
			    strip so the ticket's identity and its urgency are read in one pass. */}
			<div
				className="flex items-start justify-between gap-3 px-[18px] py-[14px]"
				style={{ background: urgencyTone.header }}
			>
				<div className="min-w-0">
					<div className="truncate text-lg font-bold tracking-tight text-slate-900">
						{ticket.table || ticket.order_type || __("Counter")}
					</div>
					<div className="truncate text-[11px] font-semibold uppercase tracking-wider text-slate-500">
						{ticket.order}
					</div>
					<div className="mt-2 flex flex-wrap items-center gap-1.5">
						<span
							className={`rounded-full px-2 py-0.5 text-[10.5px] font-bold uppercase tracking-wider ring-1 ${tone.chip}`}
						>
							{__(ticket.status)}
						</span>
						{urgencyTone.label && (
							<span
								className={`rounded-full px-2 py-0.5 text-[10.5px] font-bold uppercase tracking-wider ring-1 ${urgencyTone.chip}`}
							>
								{urgencyTone.label}
							</span>
						)}
					</div>
				</div>
				<div className="flex shrink-0 flex-col items-end gap-1">
					<span
						className={`rms-ticket-clock text-[22px] font-bold tabular-nums leading-none ${urgencyTone.clock}`}
						style={
							urgencyTone.pulse
								? { animation: "rms-pulse 1.6s ease-in-out infinite" }
								: undefined
						}
					>
						{formatTime(elapsed)}
					</span>
				</div>
			</div>

			{ticket.course && (
				<div className="border-b border-slate-100 px-[18px] py-[7px] text-[11px] font-bold uppercase tracking-wider text-slate-500">
					{ticket.course}
				</div>
			)}

			{/* Items: fixed-width quantity rail + name + modifiers + notes. The rail
			    makes quantities line up down the card; the note pill makes allergy
			    and prep instructions unmissable. */}
			<ul className="min-h-[104px] divide-y divide-slate-100 px-[18px] py-[5px]">
				{items.length === 0 ? (
					<li className="py-6 text-center text-xs text-slate-400">{__("No items.")}</li>
				) : (
					items.map((it, i) => (
						<li key={i} className="flex gap-3 py-2.5">
							<span className="flex h-8 w-11 shrink-0 items-center justify-center rounded-md bg-slate-100 text-base font-bold tabular-nums text-slate-700">
								{it.qty}×
							</span>
							<div className="min-w-0 flex-1">
								<div className="text-[15px] font-semibold leading-snug text-slate-900">
									{it.item_name || it.item_code}
								</div>
								{it.modifier_summary && (
									<div className="mt-0.5 text-[13px] text-slate-500">
										+ {it.modifier_summary}
									</div>
								)}
								{it.special_instructions && (
									<div className="mt-1.5 inline-flex items-start gap-1.5 rounded-md bg-rose-50 px-2 py-1 text-[12.5px] font-semibold leading-snug text-rose-700 ring-1 ring-rose-200">
										<svg
											width="13"
											height="13"
											viewBox="0 0 16 16"
											fill="none"
											className="mt-0.5 shrink-0"
										>
											<path
												d="M8 1.5L15 13.5H1L8 1.5z"
												stroke="currentColor"
												strokeWidth="1.5"
												strokeLinejoin="round"
											/>
											<path
												d="M8 6v3.5"
												stroke="currentColor"
												strokeWidth="1.6"
												strokeLinecap="round"
											/>
											<circle cx="8" cy="11.75" r="0.9" fill="currentColor" />
										</svg>
										{it.special_instructions}
									</div>
								)}
							</div>
						</li>
					))
				)}
			</ul>

			{/* One primary action + a secondary reprint. 48px touch height. */}
			<div className="mt-auto flex gap-2 border-t border-slate-100 p-[12px]">
				{next ? (
					<button
						type="button"
						onClick={() => onAdvance(ticket.name, next.next)}
						className={`h-12 flex-1 rounded-lg text-sm font-bold uppercase tracking-wide text-white transition active:scale-[0.98] ${next.cls}`}
					>
						{next.label}
					</button>
				) : (
					<div className="flex h-12 flex-1 items-center justify-center rounded-lg bg-slate-100 text-sm font-semibold text-slate-500">
						{__("Bumped")}
					</div>
				)}
				<button
					type="button"
					onClick={() => onPrint(ticket.name)}
					title={__("Reprint chit")}
					aria-label={__("Reprint chit")}
					className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-500 transition hover:border-slate-300 hover:text-slate-700"
				>
					<svg width="17" height="17" viewBox="0 0 16 16" fill="none">
						<path
							d="M4 6V2h8v4M4 12H2V7h12v5h-2M4 10h8v4H4v-4z"
							stroke="currentColor"
							strokeWidth="1.4"
							strokeLinejoin="round"
						/>
					</svg>
				</button>
			</div>
		</div>
	);
}

/* -------------------------------------------------------------------- chips -- */

function StationChip({ active, label, count, onClick }) {
	return (
		<button
			type="button"
			onClick={onClick}
			className="rms-station-chip inline-flex h-11 shrink-0 items-center gap-2 whitespace-nowrap rounded-full border px-4 text-sm font-semibold transition"
			style={{
				background: active ? "#0f766e" : "#ffffff",
				color: active ? "#ffffff" : "#475569",
				borderColor: active ? "#0f766e" : "#e2e8f0",
				boxShadow: active ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
			}}
		>
			{label}
			{count > 0 && (
				<span
					className="rounded-full px-2 py-0.5 text-[10.5px] font-bold tabular-nums"
					style={{
						background: active ? "rgba(255,255,255,0.18)" : "#f1f5f9",
						color: active ? "#ffffff" : "#64748b",
					}}
				>
					{count}
				</span>
			)}
		</button>
	);
}

function ConnectionChip({ conn }) {
	const stamp = conn.stamp
		? new Date(conn.stamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
		: "—";

	const map = {
		down: {
			label: __("Offline · last update {0}", [stamp]),
			cls: "bg-rose-50 text-rose-700 ring-rose-200",
			dot: "bg-rose-500",
		},
		poll: {
			label: __("Polling · updated {0}", [stamp]),
			cls: "bg-amber-50 text-amber-700 ring-amber-200",
			dot: "bg-amber-500",
		},
		live: {
			label: __("Live"),
			cls: "bg-emerald-50 text-emerald-700 ring-emerald-200",
			dot: "bg-emerald-500",
		},
	};
	const c = map[conn.state] || map.live;

	return (
		<span
			className={`rms-conn inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-xs font-bold ring-1 ${c.cls}`}
			title={__("Socket.io pushes tickets instantly; polling is the fallback.")}
		>
			<span className={`h-1.5 w-1.5 rounded-full ${c.dot}`} />
			{c.label}
		</span>
	);
}

/* --------------------------------------------------------------------- board -- */

function Board({ controller }) {
	const [s, setState] = useState(null);
	const [now, setNow] = useState(() => Date.now());

	// The clock ticks locally so timers animate every second without paying for a
	// server round-trip; the controller's own poll stays the source of truth.
	useEffect(() => {
		const t = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(t);
	}, []);

	useEffect(() => {
		controller.onState = (next) => setState(next);
		controller.push_state();
		return () => {
			controller.onState = null;
		};
	}, [controller]);

	const tickets = s ? s.tickets || [] : [];
	const stations = s ? s.stations || [] : [];
	const station = s ? s.station : null;
	const conn = (s && s.connection) || { state: "live", stamp: null };

	// Counts come from the server's own station summary, pushed down with the
	// snapshot. Counting the fetched tickets would lie the moment a station
	// filter is active: every filtered-out station would read zero.
	const counts = (s && s.station_counts) || {};

	const summary = useMemo(() => {
		const next = { active: tickets.length, queued: 0, preparing: 0, ready: 0, late: 0, stale: 0 };
		tickets.forEach((t) => {
			if (t.status === "Queued") next.queued += 1;
			if (t.status === "Preparing") next.preparing += 1;
			if (t.status === "Ready") next.ready += 1;
			const e = elapsedOf(t, now);
			if (e >= STALE_AFTER) next.stale += 1;
			else if (e >= LATE_AFTER) next.late += 1;
		});
		return next;
	}, [tickets, now]);

	if (!s) {
		return <div className="p-10 text-center text-sm text-slate-400">{__("Loading…")}</div>;
	}

	return (
		<div className="rms-kds-board flex flex-col px-[15px] pt-3" style={{ height: "calc(100vh - 64px)" }}>
			{/* Toolbar: outlet + stations scroll left, status pinned right. The
			    connection chip is global to the screen, so it never joins the
			    scrollable chip row. */}
			<div className="flex shrink-0 items-center gap-3 pb-3">
				{s.outlets && s.outlets.length > 1 && (
					<div className="relative shrink-0">
						<select
							data-fieldname="outlet"
							className="rms-outlet-picker h-11 rounded-full border border-slate-200 bg-white pl-4 pr-9 text-sm font-semibold text-slate-700 outline-none transition hover:border-slate-300 focus:border-teal-500"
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
						<span className="pointer-events-none absolute inset-y-0 right-3.5 flex items-center text-slate-400">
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

				<div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto pb-0.5">
					<StationChip
						active={!station}
						label={__("All Stations")}
						count={Object.values(counts).reduce((a, b) => a + b, 0)}
						onClick={() => controller.set_station(null)}
					/>
					{stations.map((st) => (
						<StationChip
							key={st.name}
							active={station === st.name}
							label={st.station_name}
							count={counts[st.name] || 0}
							onClick={() => controller.set_station(st.name)}
						/>
					))}
				</div>

				<div className="flex shrink-0 items-center gap-2">
					<ConnectionChip conn={conn} />
				</div>
			</div>

			{tickets.length > 0 && (
				<div className="mb-3 flex shrink-0 flex-wrap items-stretch gap-2 rounded-lg border border-slate-200 bg-slate-50 px-[10px] py-[10px]">
					<BoardMetric label={__("Active")} value={summary.active} tone="teal" />
					<BoardMetric label={__("Preparing")} value={summary.preparing} tone="amber" />
					<BoardMetric label={__("Ready")} value={summary.ready} tone="teal" />
					<BoardMetric label={__("Late")} value={summary.late} tone={summary.late ? "rose" : "slate"} />
					{summary.stale > 0 && (
						<BoardMetric label={__("Stale")} value={summary.stale} tone="slate" />
					)}
				</div>
			)}

			{tickets.length === 0 ? (
				<div className="flex flex-1 items-center justify-center rounded-2xl border border-dashed border-slate-200 bg-white">
					<div className="text-center">
						<div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-full bg-slate-100">
							<svg width="26" height="26" viewBox="0 0 24 24" fill="none" className="text-slate-400">
								<path
									d="M7 13.5V6a5 5 0 0110 0v7.5M4 13.5h16M5 13.5l-1.2 5.5A2 2 0 005.8 21h12.4a2 2 0 002-2.05L19 13.5"
									stroke="currentColor"
									strokeWidth="1.6"
									strokeLinecap="round"
									strokeLinejoin="round"
								/>
							</svg>
						</div>
						<div className="text-sm font-semibold text-slate-500">{__("Station clear")}</div>
						<div className="mt-1 text-xs text-slate-400">
							{__("New orders will appear here.")}
						</div>
					</div>
				</div>
			) : (
				<div
					className="grid min-h-0 flex-1 auto-rows-min gap-4 overflow-y-auto pb-3"
					style={{ gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))" }}
				>
					{tickets.map((t) => (
						<Ticket
							key={t.name}
							ticket={t}
							now={now}
							onAdvance={(name, status) => controller.move_ticket(name, status)}
							onPrint={(name) => controller.print_chit(name)}
						/>
					))}
				</div>
			)}
		</div>
	);
}

export function mountKds(node, controller) {
	const root = createRoot(node);
	root.render(<Board controller={controller} />);
	return () => root.unmount();
}

frappe.provide("rms.kds_ui");
rms.kds_ui.mountKds = mountKds;

