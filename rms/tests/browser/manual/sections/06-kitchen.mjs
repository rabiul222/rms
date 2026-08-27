import { gotoDesk } from "../lib.mjs";
import { ensureShift, makeOrder } from "../helpers.mjs";

/** The board is only worth filming with tickets on it, and a ticket seeded more than ten
 *  minutes ago is already red — the board warns at 5 and goes critical at 10. So every
 *  clip here fires a fresh round first. */
async function board(clip, { fresh = true } = {}) {
	await gotoDesk(clip, "rms-pos", ".rms-pos-shell");
	await ensureShift(clip.page);
	if (fresh) await makeOrder(clip.page);
	await gotoDesk(clip, "rms-kds", ".rms-kds-board");
	await clip.page.waitForTimeout(1600);
}

export default {
	id: "kitchen",
	title: "The kitchen screen",
	blurb:
		"The Kitchen Display is a work queue. Tickets arrive as orders are fired, age visibly " +
		"while they wait, and leave when the dish goes to the pass.",
	actions: [
		{
			id: "kds-tour",
			title: "Read the kitchen board",
			roles: ["Kitchen Staff", "Manager"],
			summary: "What a ticket shows and what its colour means.",
			steps: [
				"Each card is one order's work for this station.",
				"The clock on a ticket counts up from the moment it was fired.",
				"A ticket **warns at five minutes** and goes **critical at ten**.",
				"The connection dot shows the board is receiving new tickets.",
			],
			notes: [
				"The board updates by itself. If the live connection drops it falls back to polling rather than going blind — a kitchen screen that silently stops updating is worse than a slow one.",
			],
			record: async (clip) => {
				await board(clip);
				await clip.say("Each card is one order's work for this station.");
				await clip.point(".rms-ticket");
				await clip.say("The clock counts up from the moment the order was fired.");
				await clip.point(".rms-ticket-clock");
				await clip.say("A ticket warns at five minutes and goes critical at ten.");
				await clip.pause(1600);
				await clip.say("The connection dot shows the board is still receiving tickets.");
				await clip.point(".rms-conn").catch(() => {});
			},
		},
		{
			id: "kds-station-filter",
			title: "Show one station",
			roles: ["Kitchen Staff"],
			summary: "Narrow the board to the section you are working.",
			steps: [
				"Select a station chip along the top — grill, fry, bar, and so on.",
				"The board shows only tickets for that station.",
				"**All Stations** brings everything back.",
			],
			notes: [
				"Which dishes reach which station is set up on the station record, by item group. A dish in no station's groups appears on every board.",
			],
			record: async (clip) => {
				await board(clip);
				await clip.say("Station chips run along the top of the board.");
				await clip.point(".rms-station-chip");
				const chips = clip.page.locator(".rms-station-chip");
				const n = await chips.count().catch(() => 0);
				if (n > 1) {
					await clip.say("Select one to show only that section's tickets.");
					await clip.click(chips.nth(1), { settle: 1800 });
					await clip.say("All Stations brings everything back.");
					await clip.click(chips.nth(0), { settle: 1600 });
				} else {
					await clip.note(
						"This outlet has a single station, so there is nothing to filter.",
					);
				}
			},
		},
		{
			id: "kds-cook-ready-bump",
			title: "Work a ticket: start, ready, bump",
			roles: ["Kitchen Staff"],
			summary: "The three states every ticket moves through.",
			steps: [
				"Select **Start Cooking** when you pick the ticket up. It moves to *Preparing*.",
				"Select **Mark Ready** when the dish is plated. It moves to *Ready*.",
				"Select **Bump** when it leaves for the table. The ticket clears the board.",
			],
			notes: [
				"Bumping is what stops the board filling up. A ticket left at *Ready* keeps ageing and keeps taking space.",
				"The states are per ticket, not per order — a starter can be bumped while the main is still cooking.",
			],
			record: async (clip) => {
				await board(clip);
				const ticket = clip.page.locator(".rms-ticket").first();
				await clip.say("Select Start Cooking when you pick the ticket up.");
				const start = ticket.locator("button", { hasText: "Start Cooking" }).first();
				if (await start.count().catch(() => 0)) await clip.click(start, { settle: 1600 });
				await clip.say("It moves to Preparing.");
				await clip.pause(1200);
				await clip.say("Mark Ready when the dish is plated.");
				const ready = ticket.locator("button", { hasText: "Mark Ready" }).first();
				if (await ready.count().catch(() => 0)) await clip.click(ready, { settle: 1600 });
				await clip.say("Bump when it leaves for the table — the ticket clears the board.");
				const bump = ticket.locator("button", { hasText: "Bump" }).first();
				if (await bump.count().catch(() => 0)) await clip.click(bump, { settle: 2000 });
				await clip.pause(1400);
			},
		},
		{
			id: "kds-reprint-chit",
			title: "Reprint a chit",
			roles: ["Kitchen Staff", "Manager"],
			summary: "Get the paper ticket again when it is lost or unreadable.",
			steps: [
				"Find the ticket on the board.",
				"Select **Reprint chit**.",
				"The chit is sent to the station's printer.",
			],
			notes: [
				"If the station printer cannot be reached, the browser's print dialog opens instead so the chit can still be produced. That fallback is deliberate — a kitchen must not lose a ticket to a network fault.",
			],
			record: async (clip) => {
				await board(clip);
				await clip.say("Find the ticket on the board.");
				await clip.point(".rms-ticket");
				await clip.say("Select Reprint chit.");
				const chit = clip.page
					.locator("[title='Reprint chit'], button[aria-label='Reprint chit']")
					.first();
				if (await chit.count().catch(() => 0)) await clip.point(chit);
				await clip.note(
					"If the station printer is unreachable, the print dialog opens instead.",
				);
				await clip.pause(1800);
			},
		},
	],
};
