import { gotoDesk, BASE } from "../lib.mjs";
import { ensureShift, makeOrder, closeDialog, getList } from "../helpers.mjs";

export default {
	id: "orders",
	title: "Active orders",
	blurb:
		"Every bill currently open at the outlet, on one board — what is owed, how long it " +
		"has been running, and the three things you can do to it.",
	actions: [
		{
			id: "orders-board",
			title: "See every open bill",
			roles: ["Cashier", "Manager", "Waiter"],
			summary: "The board of everything unsettled, with actions on each row.",
			steps: [
				"Open **Active Orders**.",
				"Each card is an open bill: its number, table, age and amount owed.",
				"**Add** reopens the bill on the POS for another round.",
				"**Pay** goes straight to payment.",
				"**Split** moves lines onto a second bill.",
			],
			notes: [
				"This is the screen to check before closing a shift. A shift will not close while any bill here is still unsettled.",
			],
			record: async (clip) => {
				await gotoDesk(clip, "rms-pos", ".rms-pos-shell");
				await ensureShift(clip.page);
				await makeOrder(clip.page);
				await gotoDesk(clip, "rms-orders", ".rms-orders-board");
				await clip.page.waitForTimeout(1500);
				await clip.say("Active Orders lists every open bill at the outlet.");
				await clip.point(".rms-order-card");
				await clip.say("Each card shows its number, table, age and the amount owed.");
				await clip.pause(1500);
				await clip.say("Add reopens the bill for another round.");
				await clip.point(".rms-order-add").catch(() => {});
				await clip.say("Pay goes straight to payment; Split makes a second bill.");
				await clip.point(".rms-order-pay").catch(() => {});
			},
		},
		{
			id: "orders-as-report",
			title: "Open the orders list as a report",
			roles: ["Manager"],
			summary: "Move from the live board to a filterable, exportable list.",
			steps: [
				"On **Active Orders**, open the **⋯** menu.",
				"Select **Open as Report**.",
				"The same orders open as the *RMS Active Orders* report, where they can be filtered, sorted and exported.",
			],
			notes: [
				"The board is for service; the report is for questions. Use the report when you need a date range or a column the board does not show.",
			],
			record: async (clip) => {
				await gotoDesk(clip, "rms-orders", ".rms-orders-board");
				await clip.page.waitForTimeout(1400);
				await clip.say("Open the ⋯ menu on Active Orders.");
				await clip.click(".page-actions .menu-btn-group .btn, button:has-text('⋯')", {
					settle: 900,
				});
				await clip.say("Select Open as Report.");
				const item = clip.page
					.locator(".dropdown-menu a", { hasText: "Open as Report" })
					.first();
				if (await item.count().catch(() => 0)) await clip.click(item, { settle: 3000 });
				await clip.page.waitForTimeout(1800);
				await clip.note("The same orders, now filterable, sortable and exportable.");
				await clip.pause(1600);
			},
		},
		{
			id: "guest-qr",
			title: "What the guest sees from the table QR",
			roles: ["Manager"],
			summary: "The read-only menu and running bill a guest reaches by scanning.",
			steps: [
				"A guest scans the QR card standing on their table.",
				"They see the outlet's menu, and — once a bill is open — what is on it.",
				"The page is read-only. Guests cannot order or pay from it.",
			],
			notes: [
				"Each card's token is tied to one table. A card moved to a different table shows the wrong bill, so keep them where they belong.",
			],
			record: async (clip) => {
				//: A bare page.evaluate would run before the clip has ever been on the Desk,
				//  where `frappe` does not exist yet. getList gets there first.
				const rows = await getList(
					clip.page,
					"RMS Dining Table",
					{ qr_token: ["!=", ""] },
					["name", "qr_token", "table_number"],
					1,
				);
				await clip.say("A guest scans the QR card on their table.");
				if (rows && rows.length) {
					await clip.page.goto(
						`${BASE}/table?t=${encodeURIComponent(rows[0].qr_token)}`,
						{
							waitUntil: "domcontentloaded",
						},
					);
					await clip.page.waitForTimeout(2400);
					await clip.note("They see the menu, and what is currently on their bill.");
					await clip.pause(1800);
					await clip.page.mouse.wheel(0, 500);
					await clip.pause(1400);
					await clip.note("The page is read-only — guests cannot order or pay from it.");
					await clip.pause(1600);
				} else {
					await clip.note(
						"No table has a QR token yet — print QR cards from the floor plan.",
					);
					await clip.pause(1600);
				}
			},
		},
	],
};
