/** Tailwind for RMS Desk pages.
 *
 * Two constraints shape this config:
 *
 *  1. It is compiled ahead of time into a committed stylesheet, never loaded from a
 *     CDN. A POS runs on a restaurant LAN and has to keep working when the uplink
 *     drops; a browser-side JIT compiler that fails mid-service takes every price on
 *     the screen with it.
 *  2. `preflight` is off. Tailwind's reset would restyle the whole Frappe Desk around
 *     these pages — buttons, inputs, tables — and we are a guest inside Desk, not the
 *     owner of the document.
 */
module.exports = {
	content: ["./rms/public/js/**/*.{js,jsx}", "./rms/rms/page/**/*.js"],
	corePlugins: {
		preflight: false,
	},
	theme: {
		extend: {
			colors: {
				// Table statuses. These carry meaning, so they are named for the state
				// rather than the hue — a future palette change must not require reading
				// every call site to work out which grey meant "dirty".
				free: { ink: "#0f766e", fill: "#c7f5ec", text: "#0f5e57", empty: "#a5d8d0" },
				dining: { ink: "#ea580c", fill: "#ffdfc7", text: "#9a3412", empty: "#f0bd9b" },
				booked: { ink: "#6d6dcb", fill: "#dcdcf7", text: "#4c4ca0", empty: "#b8b8e8" },
				billed: { ink: "#2563eb", fill: "#dbeafe", text: "#1e40af", empty: "#a8c5f5" },
				soiled: { ink: "#94a3b8", fill: "#eef2f6", text: "#64748b", empty: "#cbd5e1" },
			},
			boxShadow: {
				table: "0 2px 6px rgba(0,0,0,.07)",
				lift: "0 8px 20px rgba(0,0,0,.13)",
			},
		},
	},
	plugins: [],
};
