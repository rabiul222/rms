/**
 * Floor plan, in React.
 *
 * Bundled by Frappe's own esbuild — it globs `*.bundle.jsx` out of `public/`, so JSX
 * needs no extra toolchain and no CDN. That matters more than convenience here: a POS
 * on a restaurant LAN has to keep rendering when the uplink drops, which rules out
 * loading React or a Tailwind JIT from the network at runtime.
 *
 * The Desk page keeps ownership of everything Frappe already does well — loading,
 * dialogs, realtime subscriptions, permissions. React owns the room: table geometry,
 * chairs, drag-to-arrange, and the toolbar above it. Mounting it as a leaf rather than
 * taking over the page is what lets those two coexist instead of being rebuilt.
 *
 * Design revision (rms-design pass):
 *   1. The top row is three tracks: outlet, areas, Arrange — the same shape as the KDS
 *      toolbar. The outlet was a Desk `page.add_field` on a line of its own, so the top
 *      of the page read as two unrelated bars in two visual languages. The area strip
 *      is bounded and scrolls sideways on overflow; Arrange is pinned `shrink-0`, or a
 *      long chain of areas pushes it off the screen.
 *   2. Each area chip carries a status swatch — the most pressing state inside that
 *      area (occupied > reserved > billed > available > dirty) — plus a proper count
 *      pill. The old chip was name + a faint number: two rooms read identically until
 *      you opened them.
 *   3. Palette is a single constant the Summary cards, the legend swatches and the
 *      furniture all read from. A summary that disagrees with the room is the same
 *      class of bug as a badge that disagrees with its list.
 *   4. Arranging tables get a hover ring: the grab affordance was `cursor: grab`
 *      alone, invisible until the pointer was already down.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";

/* ------------------------------------------------------------------ geometry -- */

//: Table surface height and the band around it where chairs sit. Positions persist in
//: these units, so changing them moves every arranged room — part of the data format.
const TOP_H = 74;
const SEAT_MARGIN = 32;
const CHAIR_W = 18;
const CHAIR_H = 22;
const CHAIR_GAP = 4;
const CELL_H = TOP_H + (CHAIR_H + CHAIR_GAP) * 2;

//: Drag snaps to this. Free pixels let a room drift out of true over months of small
//: corrections; a grid keeps it looking deliberate.
const GRID = 20;

//: Surface widths by capacity, stepped so a mixed room still aligns. A 2-top and a
//: 10-top must not share a footprint — the map's job is to show where a large party
//: can actually go.
const WIDTHS = [
	[2, 84],
	[4, 116],
	[6, 168],
	[8, 200],
	[Infinity, 232],
];

const topWidth = (seats, shape) =>
	shape === "round" ? TOP_H : WIDTHS.find(([max]) => (seats || 0) <= max)[1];

const STATUS = {
	available: "free",
	occupied: "dining",
	reserved: "booked",
	billed: "billed",
	dirty: "soiled",
};

const tone = (status) => STATUS[String(status || "").toLowerCase()] || "soiled";

/* The furniture palette. `fill` is the table surface, `ink` the saturated accents
 * (clock, taken chairs), `text` the label, `empty` the unfilled chairs. Dining moved
 * off pure orange-red toward terracotta: at service saturation, eight bright-orange
 * tables on one screen read as alarm, not as "these guests are eating". */
const PALETTES = {
	free: { ink: "#0f766e", fill: "#c7f5ec", text: "#0f5e57", empty: "#a5d8d0" },
	dining: { ink: "#c2410c", fill: "#ffe7d3", text: "#9a3412", empty: "#f3c9a8" },
	booked: { ink: "#6d6dcb", fill: "#dcdcf7", text: "#4c4ca0", empty: "#b8b8e8" },
	billed: { ink: "#2563eb", fill: "#dbeafe", text: "#1e40af", empty: "#a8c5f5" },
	soiled: { ink: "#94a3b8", fill: "#eef2f6", text: "#64748b", empty: "#cbd5e1" },
};

/** Chair seen from above: back, seat, two legs.
 *
 * Drawn rather than boxed because the shape is most of what makes a room read as
 * furniture instead of coloured rectangles. Filled means a cover actually sat in,
 * outlined means a free seat — so "big enough?" and "already full?" are both answered
 * by looking, rather than by reading two numbers and subtracting.
 */
function Chair({ x, y, angle, taken, palette }) {
	return (
		<span
			className="pointer-events-none absolute leading-none"
			style={{
				left: x - CHAIR_W / 2,
				top: y - CHAIR_H / 2,
				transform: `rotate(${angle}deg)`,
				color: taken ? palette.ink : palette.empty,
			}}
		>
			<svg viewBox="0 0 18 22" width={CHAIR_W} height={CHAIR_H} aria-hidden="true">
				<rect x="3" y="0" width="12" height="8" rx="3" fill="currentColor" />
				<rect x="2" y="9" width="14" height="5" rx="2" fill="currentColor" />
				<rect x="3" y="14" width="3" height="8" rx="1.5" fill="currentColor" />
				<rect x="12" y="14" width="3" height="8" rx="1.5" fill="currentColor" />
			</svg>
		</span>
	);
}

/** Chair placement. Round tables spread evenly from the top so a 2- or 4-top squares
 *  up to the room; rectangles seat the long sides and put a head at each end once the
 *  table is big enough to have one, which is how a table is actually laid. */
function chairLayout(seats, shape, width) {
	const n = Math.max(0, Math.min(seats || 0, 16));
	if (!n) return [];

	const cx = SEAT_MARGIN + width / 2;
	const cy = CELL_H / 2;
	const out = [];

	if (shape === "round") {
		const r = TOP_H / 2 + CHAIR_GAP + CHAIR_H / 2;
		for (let i = 0; i < n; i++) {
			const deg = -90 + (360 / n) * i;
			const rad = (deg * Math.PI) / 180;
			out.push({ x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad), angle: deg + 90 });
		}
		return out;
	}

	const ends = n >= 6 ? 2 : 0;
	const along = n - ends;
	const top = Math.ceil(along / 2);
	const edge = TOP_H / 2 + CHAIR_GAP + CHAIR_H / 2;
	const spread = (count, fn) => {
		for (let i = 0; i < count; i++) fn(SEAT_MARGIN + (width * (i + 1)) / (count + 1));
	};

	spread(top, (x) => out.push({ x, y: cy - edge, angle: 0 }));
	spread(along - top, (x) => out.push({ x, y: cy + edge, angle: 180 }));
	if (ends) {
		const side = width / 2 + CHAIR_GAP + CHAIR_H / 2;
		out.push({ x: cx - side, y: cy, angle: 90 });
		out.push({ x: cx + side, y: cy, angle: -90 });
	}
	return out;
}

/** "Table #7" for a bare number, but "T1" or "Patio 3" left alone. Blindly prefixing
 *  produces "Table #T1" — the tell of a label written against a mock-up whose tables
 *  all happened to be numbered 1..12. */
function label(number) {
	const raw = String(number ?? "");
	return /^\d+$/.test(raw.trim()) ? `${__("Table")} #${raw}` : raw;
}

function Table({ table, pos, arranging, onOpen, onDragStart }) {
	const seats = table.seating_capacity || 0;
	const shape = String(table.shape || "round").toLowerCase();
	const status = String(table.status || "available").toLowerCase();
	const width = topWidth(seats, shape);
	const palette = PALETTES[tone(status)];

	// Covers on the table now, falling back to the booked party size so a reserved
	// table shows the shape of what is coming rather than reading as empty.
	const taken = table.order
		? table.order.guest_count || 0
		: table.upcoming_reservation
		? table.upcoming_reservation.party_size || 0
		: 0;

	const chairs = useMemo(() => chairLayout(seats, shape, width), [seats, shape, width]);

	// One line under the label, always a time: how long they have been down, or when
	// the next booking walks in. Money lives in the summary — a host seating people is
	// thinking in minutes, not takings.
	let clock = "";
	if (table.order && table.occupied_since) {
		const mins = Math.max(
			0,
			Math.round(
				frappe.datetime.get_diff(frappe.datetime.now_datetime(), table.occupied_since) *
					24 *
					60
			)
		);
		clock = mins < 60 ? `${mins}m` : `${Math.floor(mins / 60)}h ${mins % 60}m`;
	} else if (table.upcoming_reservation) {
		clock = frappe.datetime
			.str_to_user(table.upcoming_reservation.reservation_datetime)
			.split(" ")
			.slice(1)
			.join(" ");
	}

	const tableLabel = label(table.table_number);
	const actionLabel = [
		tableLabel,
		__(table.status || "Available"),
		__("{0} of {1} seats", [taken, seats]),
		clock,
	]
		.filter(Boolean)
		.join(" · ");

	return (
		<div
			// `rms-floor-table` carries no styling — it is a stable hook for the browser
			// suite and for anything else reaching into the room. Tailwind class names
			// change whenever the design does; a semantic handle must not.
			className={`rms-floor-table absolute transition-transform ${
				arranging
					? "cursor-grab touch-none select-none"
					: "cursor-pointer hover:-translate-y-1"
			}`}
			style={{ left: pos.x, top: pos.y, width: width + SEAT_MARGIN * 2, height: CELL_H }}
			onClick={() => !arranging && onOpen(table.name)}
			onKeyDown={(e) => {
				if (arranging) return;
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					onOpen(table.name);
				}
			}}
			onMouseDown={(e) => arranging && onDragStart(e, table.name)}
			onTouchStart={(e) => arranging && onDragStart(e, table.name)}
			data-table={table.name}
			data-status={status}
			role={arranging ? undefined : "button"}
			tabIndex={arranging ? -1 : 0}
			aria-label={arranging ? undefined : actionLabel}
		>
			{chairs.map((c, i) => (
				<Chair key={i} {...c} taken={i < taken} palette={palette} />
			))}

			<div
				className={`absolute flex flex-col items-center justify-center gap-0.5 overflow-hidden text-center shadow-table ${
					shape === "round" ? "rounded-full" : "rounded-xl"
				} ${arranging ? "ring-2 ring-teal-500/40" : ""}`}
				style={{
					left: SEAT_MARGIN,
					top: (CELL_H - TOP_H) / 2,
					width,
					height: TOP_H,
					background: palette.fill,
				}}
			>
				<div
					className="max-w-full truncate px-2 text-[12.5px] font-bold tracking-tight"
					style={{ color: palette.text }}
				>
					{tableLabel}
				</div>
				<div
					className="flex items-center gap-1 text-[11px] font-semibold tabular-nums opacity-85"
					style={{ color: palette.text }}
				>
					<svg
						viewBox="0 0 16 16"
						width="11"
						height="11"
						fill="currentColor"
						aria-hidden="true"
					>
						<path d="M8 8a3 3 0 100-6 3 3 0 000 6zm0 1.5c-2.7 0-5 1.4-5 3.1V14h10v-1.4c0-1.7-2.3-3.1-5-3.1z" />
					</svg>
					{taken}/{seats}
				</div>
				{clock && (
					<div
						className="text-[10.5px] font-bold tabular-nums"
						style={{ color: palette.ink }}
					>
						{clock}
					</div>
				)}
			</div>
		</div>
	);
}

/* ---------------------------------------------------------------------- room -- */

function Summary({ tables }) {
	const by = (s) => tables.filter((t) => String(t.status).toLowerCase() === s).length;
	const covers = tables.reduce((n, t) => n + ((t.order && t.order.guest_count) || 0), 0);
	const open = tables.reduce((n, t) => n + ((t.order && t.order.grand_total) || 0), 0);

	// What a host scans between parties: can I seat someone, who is still eating, and
	// how much money is sitting on the floor unpaid. Colours come from PALETTES so a
	// glance at the summary agrees with the furniture below it.
	const stats = [
		{ label: __("Free"), value: by("available"), color: PALETTES.free.ink },
		{ label: __("Occupied"), value: by("occupied"), color: PALETTES.dining.ink },
		{ label: __("Reserved"), value: by("reserved"), color: PALETTES.booked.ink },
		{ label: __("Guests"), value: covers, color: "" },
		{ label: __("Open Bills"), value: format_currency(open), color: "" },
	];

	return (
		<div className="rms-floor-summary-row mb-3.5 flex flex-wrap gap-2.5">
			{stats.map((s) => (
				<div
					key={s.label}
					className="flex-1 rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-table"
					style={{ minWidth: 120 }}
				>
					<div
						className="text-2xl font-bold leading-tight tracking-tight tabular-nums text-slate-900"
						style={s.color ? { color: s.color } : undefined}
					>
						{s.value}
					</div>
					<div className="mt-0.5 text-[12px] font-semibold uppercase tracking-wider text-slate-400">
						{s.label}
					</div>
				</div>
			))}
		</div>
	);
}

/** The colour an area chip reports: the most pressing status inside the area.
 *  A host choosing between "Main Hall" and "Patio" sees trouble before opening
 *  either, instead of reading two identical pills and guessing. */
function areaSwatch(area) {
	const tables = (area && area.tables) || [];
	if (!tables.length) return PALETTES.soiled.ink;
	for (const s of ["occupied", "reserved", "billed", "available", "dirty"]) {
		if (tables.some((t) => String(t.status).toLowerCase() === s)) {
			return PALETTES[tone(s)].ink;
		}
	}
	return PALETTES.soiled.ink;
}

/** Tables that have never been arranged flow into a tidy layout, wrapping on the
 *  room's real width — a fixed columns-per-row would clip the wide tables. Those
 *  computed positions are what get saved on the first drag, so an outlet that has
 *  never been arranged is not left with everything stacked at 0,0. */
function autoLayout(tables, roomWidth) {
	const limit = Math.max(600, roomWidth) - GRID * 2;
	let x = GRID;
	let y = GRID;

	return tables.map((t) => {
		if (t.pos_x || t.pos_y) return { x: t.pos_x || 0, y: t.pos_y || 0 };
		const shape = String(t.shape || "round").toLowerCase();
		const w = topWidth(t.seating_capacity || 0, shape) + SEAT_MARGIN * 2;
		if (x > GRID && x + w > limit) {
			x = GRID;
			y += CELL_H + GRID;
		}
		const at = { x, y };
		x += w + GRID;
		return at;
	});
}

function FloorRoom({ controller }) {
	const [s, setState] = useState(null);
	const [activeArea, setActiveArea] = useState(null);
	const [arranging, setArranging] = useState(false);
	const [positions, setPositions] = useState({});
	const roomRef = useRef(null);
	const dragRef = useRef(null);
	const dirtyRef = useRef(false);
	const activeChipRef = useRef(null);

	// The Desk controller owns loading and the realtime subscription; React renders
	// whatever it hands over and calls back for the two choices the toolbar offers.
	useEffect(() => {
		controller.onState = (next) => {
			setState(next);
			setActiveArea((cur) => {
				const chosen =
					cur && next.areas.some((a) => a.name === cur) ? cur : next.areas[0]?.name || null;
				controller.active_area = chosen;
				return chosen;
			});
		};
		return () => {
			controller.onState = null;
		};
	}, [controller]);

	const areas = s ? s.areas : [];
	const outlets = s ? s.outlets : [];
	const area = areas.find((a) => a.name === activeArea);
	const tables = area ? area.tables : [];

	const chooseArea = useCallback(
		(name) => {
			controller.active_area = name;
			setActiveArea(name);
		},
		[controller]
	);

	const scrollActiveChip = useCallback(() => {
		requestAnimationFrame(() => {
			activeChipRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
		});
	}, []);

	useEffect(() => {
		scrollActiveChip();
	}, [activeArea, areas.length, scrollActiveChip]);

	useEffect(() => {
		window.addEventListener("resize", scrollActiveChip);
		return () => window.removeEventListener("resize", scrollActiveChip);
	}, [scrollActiveChip]);

	useEffect(() => {
		const width = roomRef.current ? roomRef.current.clientWidth : 900;
		const laid = autoLayout(tables, width);
		setPositions(Object.fromEntries(tables.map((t, i) => [t.name, laid[i]])));
	}, [area, tables.length]);

	const save = useCallback(() => {
		if (!dirtyRef.current) return;
		const layout = tables.map((t) => ({
			table: t.name,
			pos_x: (positions[t.name] || {}).x || 0,
			pos_y: (positions[t.name] || {}).y || 0,
		}));
		frappe
			.call({
				method: "rms.api.table.save_floor_layout",
				args: { layout: JSON.stringify(layout) },
			})
			.then(() => {
				dirtyRef.current = false;
				frappe.show_alert({ message: __("Layout saved."), indicator: "green" });
			})
			// Leave the dirty flag set so leaving Arrange again retries, rather than
			// silently discarding the manager's work.
			.catch(() =>
				frappe.show_alert({ message: __("Could not save layout."), indicator: "red" })
			);
	}, [tables, positions]);

	const onDragStart = useCallback((e, name) => {
		e.preventDefault();
		const pt = e.touches ? e.touches[0] : e;
		const box = e.currentTarget.getBoundingClientRect();
		dragRef.current = { name, dx: pt.clientX - box.left, dy: pt.clientY - box.top };
	}, []);

	useEffect(() => {
		const move = (e) => {
			if (!dragRef.current || !roomRef.current) return;
			const pt = e.touches ? e.touches[0] : e;
			const box = roomRef.current.getBoundingClientRect();
			const x = Math.max(
				0,
				Math.round((pt.clientX - box.left - dragRef.current.dx) / GRID) * GRID
			);
			const y = Math.max(
				0,
				Math.round((pt.clientY - box.top - dragRef.current.dy) / GRID) * GRID
			);
			setPositions((p) => ({ ...p, [dragRef.current.name]: { x, y } }));
			dirtyRef.current = true;
		};
		const end = () => {
			dragRef.current = null;
		};
		document.addEventListener("mousemove", move);
		document.addEventListener("touchmove", move, { passive: false });
		document.addEventListener("mouseup", end);
		document.addEventListener("touchend", end);
		return () => {
			document.removeEventListener("mousemove", move);
			document.removeEventListener("touchmove", move);
			document.removeEventListener("mouseup", end);
			document.removeEventListener("touchend", end);
		};
	}, []);

	const extent = tables.reduce(
		(acc, t) => {
			const p = positions[t.name];
			if (!p) return acc;
			const w = topWidth(t.seating_capacity || 0, String(t.shape || "round").toLowerCase());
			return {
				x: Math.max(acc.x, p.x + w + SEAT_MARGIN * 2),
				y: Math.max(acc.y, p.y + CELL_H),
			};
		},
		{ x: 0, y: 0 }
	);

	return (
		<div className="rms-floor-shell pt-3">
			{/* One row, three tracks: outlet, then areas, then Arrange — the same shape
			    as the KDS toolbar, because these are the same kind of screen.

			    The outlet used to be a Desk `page.add_field` on a line of its own above
			    this, which is what made the top of the page read as two unrelated bars:
			    a grey native select in Frappe's language, then a single oversized pill
			    stranded beside an Arrange button at the far edge.

			    Tracks, not `justify-between`: the chip strip is bounded (`min-w-0
			    flex-1`) so a site with many areas scrolls sideways instead of pushing
			    Arrange off the screen, and Arrange is `shrink-0`. */}
			<div className="rms-floor-toolbar mb-3 flex items-center gap-3">
				{outlets.length > 1 && (
					<div className="rms-floor-outlet-control relative shrink-0">
						<select
							data-fieldname="outlet"
							aria-label={__("Outlet")}
							className="rms-outlet-picker h-11 rounded-full border border-slate-200 bg-white pl-4 pr-9 text-sm font-semibold text-slate-700 outline-none transition hover:border-slate-300 focus:border-teal-500"
							style={{ appearance: "none", WebkitAppearance: "none" }}
							value={s.outlet || ""}
							onChange={(e) => controller.set_outlet(e.target.value)}
						>
							{outlets.map((o) => (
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

				<div
					className="rms-floor-area-scroll flex min-w-0 flex-1 items-center gap-2 overflow-x-auto pb-0.5"
					role="tablist"
					aria-label={__("Floor areas")}
				>
					{areas.map((a) => {
						const active = a.name === activeArea;
						return (
							<button
								type="button"
								key={a.name}
								ref={active ? activeChipRef : null}
								onClick={() => chooseArea(a.name)}
								data-area-chip={a.name}
								className={`inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full border px-4 text-sm font-semibold transition ${
									active
										? "border-teal-700 bg-teal-700 text-white shadow-sm"
										: "border-slate-200 bg-white text-slate-600 hover:border-teal-300 hover:text-teal-700"
								}`}
								style={{ minHeight: 44 }}
								role="tab"
								aria-selected={active ? "true" : "false"}
							>
								<span
									className="h-2 w-2 shrink-0 rounded-full"
									style={{ background: areaSwatch(a) }}
								/>
								<span>{a.area_name}</span>
								<span
									className={`rounded-full px-2 py-0.5 text-[10.5px] font-semibold tabular-nums ${
										active ? "bg-white/15 text-white" : "bg-slate-100 text-slate-500"
									}`}
								>
									{a.tables.length}
								</span>
							</button>
						);
					})}
				</div>

				{/* Arranging is a mode you switch into. During service a tap means "seat
				    this party"; if dragging were always live a waiter resting a thumb on
				    the screen would rearrange the room, and the layout would rot in a shift. */}
				<button
					type="button"
					onClick={() => {
						if (arranging) save();
						setArranging((v) => !v);
					}}
					className={`rms-floor-arrange shrink-0 whitespace-nowrap rounded-full border px-5 text-sm font-semibold transition ${
						arranging
							? "border-teal-700 bg-teal-700 text-white shadow-sm"
							: "border-slate-300 bg-white text-slate-600 hover:border-teal-300 hover:text-teal-700"
					}`}
					style={{ minHeight: 44 }}
					aria-pressed={arranging ? "true" : "false"}
				>
					{arranging ? __("Done") : __("Arrange")}
				</button>
			</div>

			<Summary tables={tables} />

			<div
				ref={roomRef}
				className={`rms-floor-room-react relative overflow-auto rounded-2xl border p-2 ${
					arranging ? "border-teal-400" : "border-slate-200"
				}`}
				style={{
					minHeight: 440,
					height: "calc(100vh - 330px)",
					// A warm paper ground with a cooler grid, rather than flat slate-50:
					// the room reads as a surface things sit *on*, and the two greys keep
					// the grid legible without turning the canvas into graph paper.
					backgroundColor: "#fbfaf7",
					backgroundImage: "radial-gradient(circle, #e2e8f0 1px, transparent 1px)",
					backgroundSize: "20px 20px",
					backgroundPosition: "10px 10px",
				}}
			>
				<div
					className="relative"
					style={{
						minWidth: extent.x + GRID,
						minHeight: Math.max(extent.y + GRID, 400),
					}}
				>
					{tables.map((t) => (
						<Table
							key={t.name}
							table={t}
							pos={positions[t.name] || { x: GRID, y: GRID }}
							arranging={arranging}
							onOpen={(name) => controller.open_table_actions(name)}
							onDragStart={onDragStart}
						/>
					))}
					{!tables.length && (
						<div className="p-12 text-center text-sm text-slate-400">
							{__("No tables in this area.")}
						</div>
					)}
				</div>
			</div>

			{/* Legend reads PALETTES, the same constant the furniture and the summary
			    use, so the three can never drift apart. */}
			<div className="mt-3.5 flex flex-wrap items-center gap-4 text-[13px] font-medium text-slate-500">
				{[
					["Available", PALETTES.free.ink],
					["Occupied", PALETTES.dining.ink],
					["Reserved", PALETTES.booked.ink],
					["Billed", PALETTES.billed.ink],
					["Dirty", PALETTES.soiled.ink],
				].map(([name, colour]) => (
					<span key={name} className="rms-legend-item flex items-center gap-1.5">
						<i
							className="inline-block h-2.5 w-2.5 rounded"
							style={{ background: colour }}
						/>
						{__(name)}
					</span>
				))}
			</div>
		</div>
	);
}

/** Mount into a node the Desk page owns. Returns an unmount so the page can tear the
 *  tree down on navigation instead of leaking a root per visit. */
export function mountFloor(node, controller) {
	const root = createRoot(node);
	root.render(<FloorRoom controller={controller} />);
	return () => root.unmount();
}

// esbuild bundles this as an IIFE, so hang the entry point somewhere the Desk page
// can reach it. `frappe.provide` is the framework's own idiom for this.
frappe.provide("rms.floor_ui");
rms.floor_ui.mountFloor = mountFloor;
