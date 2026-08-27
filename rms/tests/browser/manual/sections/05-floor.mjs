import { gotoDesk } from "../lib.mjs";
import { ensureShift, waitDialog, closeDialog, makeOrder, seen, isSeen } from "../helpers.mjs";

async function floor(clip) {
	await gotoDesk(clip, "rms-floor", ".rms-floor-shell");
	await clip.page.waitForSelector(".rms-floor-table", { timeout: 30000 });
	await clip.page.waitForTimeout(700);
}

/** Open the action sheet for a table in a given state, or fall back to any table. */
async function openTable(clip, state) {
	const wanted = clip.page.locator(
		`.rms-floor-table.is-${state}, .rms-floor-table[data-status='${state}']`,
	);
	const target = (await wanted.count().catch(() => 0))
		? wanted.first()
		: clip.page.locator(".rms-floor-table").first();
	await clip.click(target, { settle: 1600 });
	return target;
}

export default {
	id: "floor",
	title: "The floor plan",
	blurb:
		"A live picture of the room: who is sitting where, which bills are open, and which " +
		"tables are free. It is also where reservations and the waitlist live.",
	actions: [
		{
			id: "floor-tour",
			title: "Read the floor plan",
			roles: ["Waiter", "Manager"],
			summary: "What the colours and numbers on each table mean.",
			steps: [
				"Each shape is a table, drawn where it stands in the room.",
				"The legend names the states: **Free**, **Occupied**, **Reserved**.",
				"An occupied table shows its guest count and the number of open bills.",
				"Switch areas — terrace, main room — from the tabs.",
			],
			notes: [
				"A table shows as occupied from the moment a bill is seated at it, not from the moment food is sent. That is what stops two waiters selling the same table.",
			],
			record: async (clip) => {
				await floor(clip);
				await clip.say("Each shape is a table, drawn where it stands in the room.");
				await clip.point(".rms-floor-table");
				await clip.say("The legend names the states: Free, Occupied, Reserved.");
				await clip.point(".rms-legend-item");
				await clip.say("An occupied table shows its guests and its open bills.");
				await clip.pause(1400);
				await clip.say("Areas — terrace, main room — are tabs across the top.");
				await clip.pause(1400);
			},
		},
		{
			id: "table-actions",
			title: "Act on a table",
			roles: ["Waiter", "Cashier"],
			summary: "Open the bill, add a round, take payment, or free the table.",
			steps: [
				"Select any table to open its action sheet.",
				"**Open Order** takes you to the bill on the POS.",
				"**Add Items** opens the same bill ready for a new round.",
				"**Pay Bill** goes straight to payment.",
				"**Mark Available** frees a table nobody is sitting at.",
				"**Move To** transfers the party to another table.",
			],
			notes: [
				"The actions offered change with the table's state. A free table offers reservations and seating; an occupied one offers the bill.",
			],
			record: async (clip) => {
				await floor(clip);
				await clip.say("Select a table to open its action sheet.");
				await openTable(clip, "occupied");
				await clip.note("Open Order, Add Items and Pay Bill all reach the bill.");
				await clip.pause(1800);
				await clip.note("Mark Available frees a table; Move To transfers the party.");
				await clip.pause(1800);
				await closeDialog(clip.page).catch(() => {});
			},
		},
		{
			id: "transfer-table",
			title: "Move a party to another table",
			roles: ["Waiter"],
			summary: "Carry the open bill across to a different table.",
			steps: [
				"Select the table the guests are leaving.",
				"Choose **Move To**.",
				"Pick the destination table from the free ones offered.",
				"Select **Transfer**. The bill, its kitchen tickets and the guest count all move.",
			],
			notes: [
				"Only free tables are offered as a destination — merging two parties onto one table is a different action.",
				"The kitchen tickets follow the bill, so chits already at the pass stay correct.",
			],
			record: async (clip) => {
				await floor(clip);
				await clip.say("Select the table the guests are leaving.");
				await openTable(clip, "occupied");
				await clip.say("Choose Move To.");
				const move = clip.page.locator("button, a", { hasText: "Move To" }).first();
				if (await move.count().catch(() => 0)) {
					await clip.click(move, { settle: 1600 });
					await clip.say("Pick a free destination table, then Transfer.");
					await clip.pause(1800);
				} else {
					await clip.note("Move To appears on a table that has an open bill.");
				}
				await closeDialog(clip.page).catch(() => {});
			},
		},
		{
			id: "mark-available",
			title: "Free a table",
			roles: ["Waiter", "Manager"],
			summary: "Put a table back into service after the party has gone.",
			steps: [
				"Select the table.",
				"Choose **Mark Available**.",
				"The table turns free and can be seated again.",
			],
			notes: [
				"A table with an unpaid bill on it should be settled, not marked available — freeing it does not settle the money.",
			],
			record: async (clip) => {
				await floor(clip);
				await clip.say("Select the table the party has left.");
				await openTable(clip, "occupied");
				await clip.say("Choose Mark Available.");
				const mark = clip.page.locator("button, a", { hasText: "Mark Available" }).first();
				if (await mark.count().catch(() => 0)) {
					await clip.point(mark);
					await clip.note("The table turns free and can be seated again.");
				} else {
					await clip.note("Mark Available is offered on a table that is not free.");
				}
				await clip.pause(1500);
				await closeDialog(clip.page).catch(() => {});
			},
		},
		{
			id: "arrange-layout",
			title: "Rearrange the room",
			roles: ["Manager"],
			summary: "Drag tables to match how the room is really laid out.",
			steps: [
				"Select **Arrange** in the toolbar.",
				"Drag tables to their real positions.",
				"Select **Done**. The layout is saved for everyone.",
			],
			notes: [
				"The layout is shared, not per-terminal. Moving a table here moves it on every screen in the building.",
			],
			record: async (clip) => {
				await floor(clip);
				await clip.say("Select Arrange in the toolbar.");
				const arrange = clip.page.locator("button, a", { hasText: "Arrange" }).first();
				if (await arrange.count().catch(() => 0)) {
					await clip.click(arrange, { settle: 1400 });
					await clip.say("Drag tables to their real positions in the room.");
					const t = clip.page.locator(".rms-floor-table").first();
					const box = await t.boundingBox();
					if (box) {
						await clip.moveTo(box.x + box.width / 2, box.y + box.height / 2);
						await clip.page.mouse.down();
						await clip.moveTo(
							box.x + box.width / 2 + 130,
							box.y + box.height / 2 + 60,
							26,
						);
						await clip.page.mouse.up();
						await clip.page.waitForTimeout(900);
					}
					await clip.say("Select Done. The layout is saved for everyone.");
					const done = clip.page.locator("button, a", { hasText: "Done" }).first();
					if (await done.count().catch(() => 0))
						await clip.click(done, { settle: 1800 });
				} else {
					await clip.note("Arrange is on the floor plan toolbar.");
				}
			},
		},
		{
			id: "new-reservation",
			title: "Take a reservation",
			roles: ["Manager", "Waiter"],
			summary: "Book a table for a named party at a time.",
			steps: [
				"Select a free table, then **Reserve Table**. Or use **Reservation Book** from the **⋯** menu.",
				"Enter the guest's name, mobile, party size and time.",
				"Set how long you are holding the table for.",
				"Select **Book**. The table shows as reserved from that time.",
			],
			notes: [
				"A reservation holds the table for the duration you set. Overrunning bookings are what turn a full book into a queue at the door, so set the duration honestly.",
			],
			record: async (clip) => {
				await floor(clip);
				await clip.say("Select a free table, then Reserve Table.");
				await openTable(clip, "free");
				//: "Reservation Book" also lives in the ⋯ dropdown, which is in the DOM but
				//  hidden — matching it would wait out the visibility timeout on a control
				//  that is nowhere on screen.
				const res = seen(
					clip.page.locator("button, a", { hasText: /Reserve|Reservation/ }),
				);
				if (await isSeen(res)) {
					await clip.click(res, { settle: 1800 });
					await clip.say("Enter the guest's name, mobile, party size and time.");
					await clip
						.type(".modal.show input[data-fieldname='guest_name']", "Rahman")
						.catch(() => {});
					await clip
						.type(".modal.show input[data-fieldname='mobile']", "01711000111")
						.catch(() => {});
					await clip.say("Set how long you are holding the table, then Book.");
					await clip.pause(1600);
				} else {
					await clip.note("Reserve Table is offered on a free table.");
				}
				await closeDialog(clip.page).catch(() => {});
			},
		},
		{
			id: "reservation-book",
			title: "Work the reservation book",
			roles: ["Manager", "Waiter"],
			summary: "See today's bookings, seat them, or cancel them.",
			steps: [
				"Open the **⋯** menu on the floor plan and select **Reservation Book**.",
				"Today's bookings are listed by time.",
				"**Guest seated** turns the booking into an occupied table.",
				"**Cancel Reservation** releases the table, with a reason.",
			],
			notes: [
				"Seating from the book is what links the booking to the bill. Seating the party by hand instead leaves the reservation showing as still waiting.",
			],
			record: async (clip) => {
				await floor(clip);
				await clip.say("Open the ⋯ menu and select Reservation Book.");
				await clip.click(".page-actions .menu-btn-group .btn, button:has-text('⋯')", {
					settle: 900,
				});
				const book = clip.page
					.locator(".dropdown-menu a", { hasText: "Reservation Book" })
					.first();
				if (await book.count().catch(() => 0)) await clip.click(book, { settle: 2200 });
				await clip.note("Today's bookings, by time.");
				await clip.pause(1600);
				await clip.note("Guest seated turns a booking into an occupied table.");
				await clip.pause(1600);
				await closeDialog(clip.page).catch(() => {});
			},
		},
		{
			id: "waitlist",
			title: "Run the waitlist",
			roles: ["Manager", "Waiter"],
			summary: "Take walk-ins when the room is full, and call them back.",
			steps: [
				"Select **Waitlist** in the floor plan toolbar.",
				"Select **Add to Waitlist**, then enter the guest's name, party size and a quoted wait.",
				"When a table frees, **Notify** messages the guest.",
				"Seat them from the waitlist so the entry closes.",
			],
			notes: [
				"The quoted wait is what the guest was told, not an estimate the system made. It is kept so you can see how honest the front desk's quotes were.",
			],
			record: async (clip) => {
				await floor(clip);
				await clip.say("Select Waitlist in the toolbar.");
				const wl = seen(clip.page.locator("button, a", { hasText: "Waitlist" }));
				if (await isSeen(wl)) await clip.click(wl, { settle: 2000 });
				await clip.say(
					"Add to Waitlist takes the guest's name, party size and quoted wait.",
				);
				const add = seen(
					clip.page.locator(".modal.show button, .modal.show a", { hasText: "Add" }),
				);
				if (await isSeen(add)) await clip.click(add, { settle: 1600 });
				await clip
					.type(".modal.show input[data-fieldname='guest_name']", "Karim")
					.catch(() => {});
				await clip.note("When a table frees, Notify messages the guest.");
				await clip.pause(1700);
				await closeDialog(clip.page).catch(() => {});
			},
		},
		{
			id: "print-qr-cards",
			title: "Print table QR cards",
			roles: ["Manager"],
			summary: "Produce the cards guests scan to see the menu at their table.",
			steps: [
				"Open the **⋯** menu on the floor plan.",
				"Select **Print QR Cards**.",
				"A printable sheet is built with one card per table.",
				"Print it and stand one card on each table.",
			],
			notes: [
				"**Allow popups for the site** or the sheet never appears — the browser blocks the print window silently.",
				"Each card carries that table's own token. Cards are not interchangeable between tables.",
			],
			record: async (clip) => {
				await floor(clip);
				await clip.say("Open the ⋯ menu on the floor plan.");
				await clip.click(".page-actions .menu-btn-group .btn, button:has-text('⋯')", {
					settle: 900,
				});
				await clip.say("Select Print QR Cards.");
				const qr = clip.page.locator(".dropdown-menu a", { hasText: "QR" }).first();
				if (await qr.count().catch(() => 0)) await clip.point(qr);
				await clip.note(
					"A sheet is built with one card per table — allow popups for the site.",
				);
				await clip.pause(1800);
			},
		},
	],
};
