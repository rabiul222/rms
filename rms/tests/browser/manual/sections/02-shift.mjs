import { gotoDesk } from "../lib.mjs";
import {
	ensureShift,
	ensureNoShift,
	settleOpenOrders,
	waitDialog,
	closeDialog,
	api,
} from "../helpers.mjs";
import { OUTLET } from "../lib.mjs";

export default {
	id: "shift",
	title: "Opening and closing the day",
	blurb:
		"A till that is not on an open shift cannot take money — Send to Kitchen and Pay are " +
		"both dead until one is running. Opening declares the float; closing counts it back " +
		"and records the variance against your name.",
	actions: [
		{
			id: "open-shift",
			title: "Open a shift",
			roles: ["Cashier", "Manager"],
			summary: "Declare the opening float and start taking money on this terminal.",
			steps: [
				"Open the **POS** screen. With no shift running, the top-right button reads **Open Shift**.",
				"Select **Open Shift**.",
				"Count the cash drawer and enter the amount as the **Opening Float Cash**.",
				"Select **Open**. The shift number appears beside the screen title and the till goes live.",
			],
			notes: [
				"The float you declare here is what the Z report reconciles against at the end of the night. Guessing it guarantees a variance that is not a real one.",
				"A shift belongs to one user on one outlet. If a colleague already has a shift open at this outlet under their own login, yours is separate — takings do not merge.",
			],
			record: async (clip) => {
				await gotoDesk(clip, "rms-pos", ".rms-pos-shell");
				await ensureNoShift(clip.page);
				await clip.page.reload({ waitUntil: "domcontentloaded" });
				await clip.page.waitForSelector(".rms-pos-shell", { timeout: 45000 });
				await clip.page.waitForTimeout(1400);
				await clip.say("With no shift running, the till cannot take money yet.");
				await clip.say("Select Open Shift.");
				await clip.click("button:has-text('Open Shift')", { settle: 1200 });
				await waitDialog(clip.page, "Open Shift");
				await clip.say("Count the drawer and enter it as the opening float.");
				await clip.type(".modal.show input[data-fieldname='opening_float_cash']", "5000");
				await clip.say("Select Open. The shift number appears beside the title.");
				await clip.click(".modal.show .btn-primary", { settle: 3000 });
				await clip.page.waitForTimeout(1800);
				await clip.note("The till is live.");
			},
		},
		{
			id: "clock-in",
			title: "Clock in and out",
			roles: ["Waiter", "Cashier", "Kitchen Staff"],
			summary: "Record your own hours against the outlet.",
			steps: [
				"On the **POS** screen, open the **⋯** menu at the top right.",
				"Select **Clock In**.",
				"Check the hourly rate shown and select **Clock In** to confirm.",
				"At the end of your shift, the same menu offers **Clock Out**.",
			],
			notes: [
				"Clocking in is separate from opening a shift. A shift is a cash drawer; a clock-in is your hours. A waiter who never touches the till still clocks in.",
				"Hours recorded here feed the labour cost line in the prime-cost figures. They do not post payroll — RMS deliberately does not reach into HR.",
			],
			record: async (clip) => {
				await gotoDesk(clip, "rms-pos", ".rms-pos-shell");
				await ensureShift(clip.page);
				await clip.say("Your own hours are on the ⋯ menu, top right.");
				await clip.click(".page-actions .menu-btn-group .btn, button:has-text('⋯')", {
					settle: 900,
				});
				const item = clip.page
					.locator(".dropdown-menu a", { hasText: /Clock (In|Out)/ })
					.first();
				await clip.say("Select Clock In.");
				await clip.click(item, { settle: 1400 });
				const dlg = clip.page.locator(".modal.show").last();
				if (await dlg.isVisible().catch(() => false)) {
					await clip.say("Check the rate, then confirm.");
					await clip.pause(1200);
					await closeDialog(clip.page);
				}
				await clip.note("The same menu offers Clock Out at the end of your shift.");
			},
		},
		{
			id: "whos-on-duty",
			title: "See who is on duty",
			roles: ["Manager", "Cashier"],
			summary: "Check which staff are currently clocked in at this outlet.",
			steps: [
				"On the **POS** screen, open the **⋯** menu.",
				"Select **Who's On Duty**.",
				"The list shows every person clocked in, with their hours so far.",
			],
			notes: [
				"This is the fastest way to answer 'who is still here' before closing the shift — an open clock-in left running overnight quietly inflates the labour cost.",
			],
			record: async (clip) => {
				await gotoDesk(clip, "rms-pos", ".rms-pos-shell");
				await ensureShift(clip.page);
				await clip.say("Open the ⋯ menu.");
				await clip.click(".page-actions .menu-btn-group .btn, button:has-text('⋯')", {
					settle: 900,
				});
				await clip.say("Select Who's On Duty.");
				await clip.click(
					clip.page.locator(".dropdown-menu a", { hasText: "On Duty" }).first(),
					{
						settle: 1800,
					},
				);
				await clip.note("Everyone clocked in, with their hours so far.");
				await clip.pause(1800);
				await closeDialog(clip.page);
			},
		},
		{
			id: "close-shift",
			title: "Close the shift — Z report",
			roles: ["Cashier", "Manager"],
			summary: "Count the drawer back, record the variance, and lock the shift.",
			steps: [
				"Settle or void every open bill first. A shift will refuse to close while an order is unsettled.",
				"On the **POS** screen, select **Close Shift** at the top right.",
				"The Z report shows the expected cash — opening float plus cash takings.",
				"Count the drawer and enter the real figure as **Counted Cash**.",
				"Any difference is shown as the cash variance. Add a note explaining it.",
				"Select **Close Shift**. The session locks and the variance is posted.",
			],
			notes: [
				"**The variance is posted as a journal entry, not just recorded on the session.** A shift closed with a wrong count is a real accounting correction afterwards, so count twice.",
				"Closing is blocked while any order on the shift is still unsettled — that is deliberate, since cash collected against an unposted document is the one thing this system will not allow.",
			],
			record: async (clip) => {
				await gotoDesk(clip, "rms-pos", ".rms-pos-shell");
				await ensureShift(clip.page);
				//: The dialog will not open while anything is unsettled — that is the point of
				//  the first written step, so clear the decks before filming the rest.
				await settleOpenOrders(clip.page);
				//: The POS raises its own "Open Shift" dialog when it boots without one, and
				//  `ensureShift` then creates the shift *behind* it over the API. The modal is
				//  now stale but still on screen, and a Bootstrap backdrop swallows every click
				//  aimed at the page underneath — the failure reads as an unclickable button
				//  that Playwright can plainly see. Reload now that the shift exists.
				await clip.page.reload({ waitUntil: "domcontentloaded" });
				await clip.page.waitForSelector(".rms-pos-shell", { timeout: 45000 });
				await clip.page.waitForTimeout(1600);
				await clip.say("Settle every open bill, then select Close Shift.");
				await clip.click("button:has-text('Close Shift')", { settle: 1600 });
				const dlg = await waitDialog(clip.page, "Close Shift").catch(() => null);
				if (!dlg) {
					await clip.note("A shift will not close while an order is still unsettled.");
					return;
				}
				await clip.say("The Z report shows the expected cash for the drawer.");
				await clip.point(".modal.show .modal-body");
				await clip.say("Count the drawer and enter the real figure.");
				await clip.type(".modal.show input[data-fieldname='counted_cash']", "5000");
				await clip.say(
					"Any difference is shown as the variance. Explain it in the notes.",
				);
				await clip
					.type(
						".modal.show [data-fieldname='closing_notes'] textarea, .modal.show textarea",
						"Counted twice, drawer agrees.",
					)
					.catch(() => {});
				await clip.note("Select Close Shift to lock the session and post the variance.");
				await closeDialog(clip.page);
			},
		},
	],
};
