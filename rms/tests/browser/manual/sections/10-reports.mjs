import { BASE, OUTLET } from "../lib.mjs";

/** Reports are filmed with the outlet filter already applied. A report run against an
 *  outlet with no trade in the window is indistinguishable from a broken one, and an
 *  empty table is not worth a video. */
async function report(clip, name, { filtered = true } = {}) {
	const url = `${BASE}/app/query-report/${encodeURIComponent(name)}${
		filtered ? `?outlet=${encodeURIComponent(OUTLET)}` : ""
	}`;
	await clip.page.goto(url, { waitUntil: "domcontentloaded" });
	await clip.page
		.waitForSelector(".dt-scrollable, .report-wrapper, .no-result", { timeout: 60000 })
		.catch(() => {});
	await clip.page.waitForTimeout(2600);
}

export default {
	id: "reports",
	title: "Reports",
	blurb:
		"Seven reports answer the questions a restaurant actually asks: what did we take, " +
		"what makes money, where did the stock go, what was given away, and what needs ordering.",
	actions: [
		{
			id: "report-daily-sales",
			title: "Daily sales summary",
			roles: ["Manager"],
			summary: "What the outlet took, by day and by tender.",
			steps: [
				"Open **RMS Daily Sales Summary** from the workspace.",
				"Set the outlet and the date range.",
				"Read the takings broken down by tender and order type.",
				"Export with the menu at the top right if you need it elsewhere.",
			],
			notes: [
				"This is the report to reconcile against the Z report. A difference between them is a shift that was closed with a miscount, not a missing sale.",
			],
			record: async (clip) => {
				await report(clip, "RMS Daily Sales Summary");
				await clip.say("Daily Sales Summary: what the outlet took.");
				await clip.pause(1700);
				await clip.say("Set the outlet and date range in the filter bar.");
				await clip.point(".page-form, .filter-section").catch(() => {});
				await clip.say("Takings are broken down by tender and order type.");
				await clip.page.mouse.wheel(0, 320);
				await clip.pause(1800);
			},
		},
		{
			id: "report-menu-engineering",
			title: "Menu engineering",
			roles: ["Manager"],
			summary: "Which dishes earn their place on the menu.",
			steps: [
				"Open **RMS Menu Engineering**.",
				"Each dish is placed by how well it sells against how much it makes.",
				"Use it to decide what to promote, reprice, rework or remove.",
			],
			notes: [
				"**A dish with no recipe shows as pure margin** and will look like your best performer. Check the recipe before acting on a surprising result — see *Write a recipe*.",
			],
			record: async (clip) => {
				await report(clip, "RMS Menu Engineering");
				await clip.say("Menu Engineering ranks dishes by sales against margin.");
				await clip.pause(1800);
				await clip.say("Use it to decide what to promote, reprice, rework or remove.");
				await clip.page.mouse.wheel(0, 320);
				await clip.pause(1800);
				await clip.note(
					"A dish with no recipe shows as pure margin — check before acting.",
				);
				await clip.pause(1800);
			},
		},
		{
			id: "report-stock-variance",
			title: "Stock variance",
			roles: ["Manager"],
			summary: "What the recipes say you used against what actually left the store.",
			steps: [
				"Open **RMS Stock Variance**.",
				"Set the outlet and the period.",
				"Compare theoretical usage with actual movement.",
				"Investigate the largest gaps first — they are portioning, wastage or loss.",
			],
			notes: [
				"This report is the reason recipes and wastage percentages have to be honest. Garbage in the recipe makes every variance line meaningless.",
			],
			record: async (clip) => {
				await report(clip, "RMS Stock Variance");
				await clip.say("Stock Variance compares recipe usage with real stock movement.");
				await clip.pause(1800);
				await clip.say("Investigate the largest gaps first.");
				await clip.page.mouse.wheel(0, 300);
				await clip.pause(1700);
			},
		},
		{
			id: "report-void-discount",
			title: "Void and discount audit",
			roles: ["Manager"],
			summary: "Everything taken off a bill, and who took it off.",
			steps: [
				"Open **RMS Void and Discount Audit**.",
				"Set the outlet and period.",
				"Every void and discount is listed with its reason and the staff member responsible.",
			],
			notes: [
				"This is the control report. Read it regularly rather than after a suspicion — a pattern is only visible over weeks.",
			],
			record: async (clip) => {
				await report(clip, "RMS Void and Discount Audit");
				await clip.say("Every void and discount, with its reason.");
				await clip.pause(1800);
				await clip.say("And the staff member who authorised it.");
				await clip.page.mouse.wheel(0, 280);
				await clip.pause(1700);
			},
		},
		{
			id: "report-active-orders",
			title: "Active orders report",
			roles: ["Manager", "Cashier"],
			summary: "The open bills, as a filterable list rather than a board.",
			steps: [
				"Open **RMS Active Orders**.",
				"Filter by outlet, table or age.",
				"Use it before closing a shift to find what is still unsettled.",
			],
			notes: [
				"The same data as the Active Orders board. The board is for service; this is for questions.",
			],
			record: async (clip) => {
				await report(clip, "RMS Active Orders");
				await clip.say("Active Orders as a filterable, exportable list.");
				await clip.pause(1700);
				await clip.say("Use it before closing a shift to find what is still unsettled.");
				await clip.pause(1700);
			},
		},
		{
			id: "report-kitchen-display",
			title: "Kitchen display report",
			roles: ["Manager"],
			summary: "Ticket history and how long the kitchen took.",
			steps: [
				"Open **RMS Kitchen Display**.",
				"Set the outlet and period.",
				"Read the tickets with their timings to see where service slowed.",
			],
			notes: [
				"The live board only shows what is still open. This is where you look at what already went out.",
			],
			record: async (clip) => {
				await report(clip, "RMS Kitchen Display");
				await clip.say("Kitchen Display report: tickets and how long they took.");
				await clip.pause(1800);
				await clip.say("Read it to see where service slowed.");
				await clip.page.mouse.wheel(0, 280);
				await clip.pause(1700);
			},
		},
		{
			id: "report-reorder",
			title: "Reorder suggestions",
			roles: ["Manager"],
			summary: "What to buy, based on what you have been selling.",
			steps: [
				"Open **RMS Reorder Suggestions**.",
				"Set the outlet.",
				"Work down the suggested quantities when placing the order.",
			],
			notes: [
				"Suggestions come from recipe consumption against stock on hand, so they are only as good as the recipes behind them.",
			],
			record: async (clip) => {
				await report(clip, "RMS Reorder Suggestions");
				await clip.say("Reorder Suggestions: what to buy, from what you have sold.");
				await clip.pause(1800);
				await clip.say("Work down the suggested quantities when placing the order.");
				await clip.pause(1700);
			},
		},
	],
};
