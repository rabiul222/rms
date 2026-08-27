import { gotoDesk } from "../lib.mjs";
import { ensureShift, waitDialog, closeDialog, makeOrder, freeTable } from "../helpers.mjs";

/** Put a clip on a live POS with a shift running — the starting position for this whole
 *  section. Without a shift the two buttons every clip ends on are disabled. */
async function pos(clip) {
	await gotoDesk(clip, "rms-pos", ".rms-pos-shell");
	await ensureShift(clip.page);
	await clip.page.waitForSelector(".rms-item-card", { timeout: 30000 });
	await clip.page.waitForTimeout(600);
}

/** The table picker's own tiles.
 *
 *  **Not `.rms-floor-table`** — that is the floor plan screen. The picker dialog builds its
 *  own grid (`open_table_picker` in rms_pos.js) with `.rms-picker-table`, and each tile
 *  carries its state as `rms-status-<status>`. Only a free one can be seated. */
const FREE_TILE = ".modal.show .rms-picker-table.rms-status-available";

/** Seat the bill at a table. Dine-In will not fire to the kitchen without one, so most
 *  clips in this section need it done before they reach the interesting part. */
async function seat(clip) {
	const pick = clip.page.locator(".rms-pick-table");
	if (!(await pick.count().catch(() => 0))) return;
	await pick.first().click();
	await clip.page.waitForTimeout(1400);
	const free = clip.page.locator(FREE_TILE).first();
	if (await free.count().catch(() => 0)) {
		await free.click();
		await clip.page.waitForTimeout(1400);
	}
	await closeDialog(clip.page).catch(() => {});
}

export default {
	id: "order",
	title: "Taking an order",
	blurb:
		"The POS is two halves: the menu on the left, the bill on the right. Everything in " +
		"this section happens on that one screen.",
	actions: [
		{
			id: "pos-tour",
			title: "The POS screen",
			roles: ["Cashier", "Waiter"],
			summary: "What each part of the till is for.",
			steps: [
				"The **outlet name** sits top-left; the shift number beside the title tells you the till is live.",
				"The **menu grid** fills the left. Each card is a dish, with its price and the count already on the bill.",
				"The **order type** strip — Dine-In, Takeaway, Counter, Delivery — is above the bill.",
				"The **bill** is on the right: the table, the lines, the totals.",
				"**Send to Kitchen** and **Pay** are at the foot of the bill.",
			],
			notes: [
				"The count on a menu card and the line in the bill are the same number shown twice. Adding the same dish again rolls the quantity up rather than opening a second line.",
			],
			record: async (clip) => {
				await pos(clip);
				await clip.say(
					"The outlet name is top-left; the shift number says the till is live.",
				);
				await clip.point(".rms-pos-toolbar");
				await clip.say("The menu grid fills the left — one card per dish.");
				await clip.point(".rms-item-grid");
				await clip.say(
					"Order type sits above the bill: Dine-In, Takeaway, Counter, Delivery.",
				);
				await clip.point(".rms-order-types");
				await clip.say("The bill is on the right: the table, the lines, the totals.");
				await clip.point(".rms-pos-right");
				await clip.say("Send to Kitchen and Pay are at the foot of the bill.");
				await clip.point(".rms-cart-actions");
			},
		},
		{
			id: "add-item",
			title: "Add a dish to the bill",
			roles: ["Cashier", "Waiter"],
			summary: "The single most common action on the till.",
			steps: [
				"Select the dish's card in the menu grid.",
				"The line appears in the bill on the right, and the card's count goes up.",
				"Select the same card again to add another. The line's quantity rolls up — it does not open a second line.",
			],
			notes: [
				"Adding a dish does **not** send it to the kitchen. Nothing is cooked until you select Send to Kitchen.",
			],
			record: async (clip) => {
				await pos(clip);
				await clip.say("Select a dish's card in the menu grid.");
				const card = clip.page.locator(".rms-item-card").nth(3);
				await clip.click(card, { settle: 900 });
				await clip.say("The line appears in the bill, and the card's count goes up.");
				await clip.point(".rms-cart-lines");
				await clip.say(
					"Select it again — the quantity rolls up rather than opening a second line.",
				);
				await clip.click(card, { settle: 1100 });
				await clip.point(".rms-cart-line");
			},
		},
		{
			id: "search-menu",
			title: "Find a dish",
			roles: ["Cashier", "Waiter"],
			summary: "Search by name, or narrow the grid to one course.",
			steps: [
				"Type any part of the dish's name into **Search menu…**. The grid narrows as you type.",
				"Or select a group from the dropdown on the left to show one course at a time.",
				"The count beside the grid tells you how many dishes are currently shown.",
				"Clear the search box to bring the whole menu back.",
			],
			notes: [
				"Search matches the item name, so a guest asking for 'the chicken one' is a search for `chicken`, not a scroll.",
			],
			record: async (clip) => {
				await pos(clip);
				await clip.say("Type any part of the name into Search menu.");
				await clip.type(".rms-item-search", "chicken", { delay: 110 });
				await clip.page.waitForTimeout(900);
				await clip.note("The grid narrows as you type.");
				await clip.point(".rms-shown-count");
				await clip.say("Clear it to bring the whole menu back.");
				await clip.page.locator(".rms-item-search").fill("");
				await clip.page.waitForTimeout(900);
				await clip.say("Or narrow the grid to a single course.");
				const group = clip.page.locator(".rms-group-select").first();
				await clip.click(group, { settle: 600 });
				const opts = await group
					.locator("option")
					.allTextContents()
					.catch(() => []);
				const target = opts.find((o) => !/all menu/i.test(o));
				if (target) {
					await group.selectOption({ label: target });
					await clip.page.waitForTimeout(1200);
				}
				await clip.note("The count beside the grid says how many dishes are shown.");
				await clip.point(".rms-shown-count");
			},
		},
		{
			id: "change-qty",
			title: "Change a quantity",
			roles: ["Cashier", "Waiter"],
			summary: "Put the line's count up or down without retyping the order.",
			steps: [
				"Find the line in the bill.",
				"Select **+** to add one, or **−** to take one off.",
				"Taking the last one off removes the line entirely.",
			],
			notes: [
				"The same **+** and **−** appear on the menu card, so you can adjust from whichever side you are already looking at.",
			],
			record: async (clip) => {
				await pos(clip);
				await clip.click(clip.page.locator(".rms-item-card").nth(2), { settle: 800 });
				await clip.say("Find the line in the bill.");
				await clip.point(".rms-cart-line");
				await clip.say("Select + to add one.");
				await clip.click(".rms-cart-line .rms-qty-up", { settle: 800 });
				await clip.click(".rms-cart-line .rms-qty-up", { settle: 900 });
				await clip.say("Select − to take one off.");
				await clip.click(".rms-cart-line .rms-qty-down", { settle: 900 });
				await clip.note("Taking the last one off removes the line entirely.");
				await clip.point(".rms-cart-totals");
			},
		},
		{
			id: "remove-line",
			title: "Remove a line, or clear the bill",
			roles: ["Cashier", "Waiter"],
			summary: "Take one dish off, or start the whole order again.",
			steps: [
				"Select the **×** at the end of a line to take that dish off the bill.",
				"To abandon the whole order, select **Clear** at the top of the bill.",
				"Confirm. Anything already sent to the kitchen stays on the bill — only the un-sent round is cleared.",
			],
			notes: [
				"**Clear is not a void.** It discards a bill you have not sent yet. A dish already fired to the kitchen has been cooked, and taking it off is a void with a reason — a different, audited action.",
			],
			record: async (clip) => {
				await pos(clip);
				await clip.click(clip.page.locator(".rms-item-card").nth(1), { settle: 700 });
				await clip.click(clip.page.locator(".rms-item-card").nth(4), { settle: 900 });
				await clip.say("Select the × at the end of a line to take that dish off.");
				await clip.click(".rms-cart-line .rms-line-remove", { settle: 1100 });
				await clip.say("To abandon the whole order, select Clear at the top of the bill.");
				await clip.click(".rms-clear-cart", { settle: 1200 });
				const dlg = clip.page.locator(".modal.show").last();
				if (await dlg.isVisible().catch(() => false)) {
					await clip.note("Anything already sent to the kitchen stays on the bill.");
					await clip.pause(1200);
					await closeDialog(clip.page);
				}
			},
		},
		{
			id: "order-type",
			title: "Choose the order type",
			roles: ["Cashier", "Waiter"],
			summary: "Dine-In, Takeaway, Counter or Delivery — set before you send.",
			steps: [
				"Select the type in the strip above the bill.",
				"**Dine-In** needs a table before it can be sent to the kitchen.",
				"**Takeaway**, **Counter** and **Delivery** do not — they can be sent and paid straight away.",
			],
			notes: [
				"Order type drives more than a label: it decides whether a table is held, whether service charge applies, and how the sale is grouped in the daily summary. Change it before sending, not after.",
			],
			record: async (clip) => {
				await pos(clip);
				await clip.say("The order type strip sits above the bill.");
				await clip.point(".rms-order-types");
				await clip.say("Takeaway needs no table — send and pay straight away.");
				const takeaway = clip.page
					.locator(".rms-order-type", { hasText: "Takeaway" })
					.first();
				if (await takeaway.count().catch(() => 0))
					await clip.click(takeaway, { settle: 1200 });
				await clip.say("Dine-In holds a table, so it asks for one before it will send.");
				const dinein = clip.page
					.locator(".rms-order-type", { hasText: "Dine-In" })
					.first();
				if (await dinein.count().catch(() => 0))
					await clip.click(dinein, { settle: 1400 });
				await clip.point(".rms-pick-table");
			},
		},
		{
			id: "select-table",
			title: "Seat the bill at a table",
			roles: ["Waiter", "Cashier"],
			summary: "Attach a dine-in bill to the table the guests are sitting at.",
			steps: [
				"With **Dine-In** selected, choose **Select Table** at the top of the bill.",
				"Pick the table from the floor plan.",
				"The table's number replaces 'No table yet', and the table shows as occupied on the floor screen.",
			],
			notes: [
				"The table is held from the moment you seat the bill, not from the moment you send it — so seating early is how you stop two waiters selling the same table.",
			],
			record: async (clip) => {
				await pos(clip);
				await clip.click(clip.page.locator(".rms-item-card").nth(3), { settle: 800 });
				await clip.say("With Dine-In selected, choose Select Table.");
				await clip.click(".rms-pick-table", { settle: 1600 });
				await clip.say("The picker shows every table, with its state.");
				await clip.pause(1200);
				await clip.say("Pick a free one. Occupied and billed tables cannot be chosen.");
				const t = clip.page.locator(FREE_TILE).first();
				if (await t.count().catch(() => 0)) await clip.click(t, { settle: 1800 });
				await closeDialog(clip.page).catch(() => {});
				await clip.note("The table number replaces 'No table yet'.");
				await clip.point(".rms-pos-right");
			},
		},
		{
			id: "attach-guest",
			title: "Attach a guest to the bill",
			roles: ["Cashier", "Waiter"],
			summary: "Name the customer so loyalty and history follow the sale.",
			steps: [
				"Select **Add Guest** at the top of the bill.",
				"Search for an existing customer, or create one.",
				"Select **Attach**. The guest's name and any loyalty balance appear on the bill.",
			],
			notes: [
				"Loyalty points can only be earned or redeemed on a bill that has a guest attached. Attaching after payment is too late — attach before you take the money.",
			],
			record: async (clip) => {
				await pos(clip);
				await clip.click(clip.page.locator(".rms-item-card").nth(2), { settle: 800 });
				await clip.say("Select Add Guest at the top of the bill.");
				await clip.click(".rms-pick-guest", { settle: 1600 });
				await waitDialog(clip.page, "Guest").catch(() => {});
				await clip.say("Search for the customer by name or phone.");
				await clip.pause(1400);
				await clip.note("Select Attach — the name and loyalty balance join the bill.");
				await clip.pause(1200);
				await closeDialog(clip.page);
			},
		},
		{
			id: "send-kitchen",
			title: "Send the order to the kitchen",
			roles: ["Cashier", "Waiter"],
			summary: "Fire the round. This is the point food starts being cooked.",
			steps: [
				"Check the bill is right — this is the last quiet moment.",
				"Select **Send to Kitchen**.",
				"The order number is confirmed, and the lines move into the sent part of the bill.",
				"Tickets appear on the kitchen screen at the station each dish belongs to.",
			],
			notes: [
				"**Sending is not paying.** The bill stays open afterwards so the table can order more; Pay is a separate step.",
				"Only un-sent lines are fired. Sending a second time sends only what you have added since — the kitchen never sees a dish twice.",
			],
			record: async (clip) => {
				await pos(clip);
				await clip.click(clip.page.locator(".rms-item-card").nth(3), { settle: 700 });
				await clip.click(clip.page.locator(".rms-item-card").nth(5), { settle: 800 });
				await seat(clip);
				await clip.say("Check the bill — this is the last quiet moment.");
				await clip.point(".rms-cart-lines");
				await clip.say("Select Send to Kitchen.");
				await clip.click(".rms-send-kitchen", { settle: 3200 });
				await clip.page.waitForTimeout(1600);
				await clip.note(
					"The order is confirmed and the lines move into the sent part of the bill.",
				);
				await clip.pause(1600);
			},
		},
		{
			id: "add-round",
			title: "Add a second round",
			roles: ["Waiter", "Cashier"],
			summary: "A seated table orders more; only the new lines reach the kitchen.",
			steps: [
				"Open the bill again — from the table on the floor plan, or from **Active Orders**.",
				"The bill opens in 'adding to' mode, with a banner naming the order.",
				"Add the new dishes exactly as before.",
				"Select **Send to Kitchen**. Only the new lines are fired; the first round is not cooked twice.",
			],
			notes: [
				"The banner at the top of the bill is how you tell an add-on round from a fresh order. If it is not there, you are about to start a **new** bill for the same table.",
			],
			record: async (clip) => {
				await pos(clip);
				await makeOrder(clip.page);
				//: Filmed from the Active Orders board rather than the POS chip. Both routes
				//  reach the same place, and the board is the one the written steps name —
				//  it also puts "Add" on the card as a visible control, which is the point.
				await gotoDesk(clip, "rms-orders", ".rms-orders-board");
				await clip.page.waitForSelector(".rms-order-card", { timeout: 30000 });
				await clip.page.waitForTimeout(1200);
				await clip.say("Reopen the table's bill from Active Orders.");
				await clip.point(".rms-order-card");
				await clip.say("Select Add on the bill's card.");
				await clip.click(".rms-order-add", { settle: 3000 });
				await clip.page.waitForSelector(".rms-pos-shell", { timeout: 45000 });
				await clip.page.waitForTimeout(1600);
				await clip.note("The bill opens in 'adding to' mode, with a banner naming it.");
				await clip.point(".rms-adding-banner").catch(() => {});
				await clip.say("Add the new dishes as usual.");
				await clip.click(clip.page.locator(".rms-item-card").nth(6), { settle: 1200 });
				await clip.say("Send to Kitchen fires only the new lines.");
				await clip.click(".rms-send-kitchen", { settle: 3400 });
				await clip.pause(1800);
			},
		},
	],
};
