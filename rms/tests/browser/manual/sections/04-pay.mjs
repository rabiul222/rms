import { gotoDesk, BASE } from "../lib.mjs";
import { ensureShift, waitDialog, closeDialog, makeOrder } from "../helpers.mjs";

/** A counter sale: the shortest honest route to a payment dialog, with no table to hold
 *  and nothing to fire first. Every clip in this section starts from one unless it needs
 *  a seated bill specifically. */
async function counterCart(clip, n = 2) {
	await gotoDesk(clip, "rms-pos", ".rms-pos-shell");
	await ensureShift(clip.page);
	await clip.page.waitForSelector(".rms-item-card", { timeout: 30000 });
	const counter = clip.page.locator(".rms-order-type", { hasText: "Counter" }).first();
	if (await counter.count().catch(() => 0)) {
		await counter.click();
		await clip.page.waitForTimeout(900);
	}
	for (let i = 0; i < n; i++) {
		await clip.page
			.locator(".rms-item-card")
			.nth(3 + i)
			.click();
		await clip.page.waitForTimeout(450);
	}
	await clip.page.waitForTimeout(500);
}

export default {
	id: "pay",
	title: "Taking payment",
	blurb:
		"Payment is one dialog. It carries the amount owed, the tender tiles, a keypad, the " +
		"change due and — where a guest is attached — their loyalty points. Nothing is posted " +
		"until you select Take Payment.",
	actions: [
		{
			id: "pay-cash",
			title: "Take a cash payment",
			roles: ["Cashier"],
			summary: "The ordinary sale, end to end.",
			steps: [
				"With the bill built, select **Pay**.",
				"The dialog opens on the amount payable.",
				"Choose **Cash** from the tender tiles.",
				"Enter what the guest handed over, or select **Exact** if they gave the right money.",
				"The change due is worked out for you.",
				"Select **Take Payment**. The invoice number is confirmed and the receipt is offered.",
			],
			notes: [
				"**Change is calculated, not guessed.** Handing back a figure you worked out in your head is how a drawer comes up short at the Z report.",
				"Nothing is posted until Take Payment. Closing the dialog before then leaves the bill exactly as it was.",
			],
			record: async (clip) => {
				await counterCart(clip, 2);
				await clip.say("With the bill built, select Pay.");
				await clip.click(".rms-pay", { settle: 2200 });
				await waitDialog(clip.page, "Payment");
				await clip.say("The dialog opens on the amount payable.");
				await clip.point(".modal.show .rms-pay-total");
				await clip.say("Choose the tender the guest is paying with.");
				const cash = clip.page
					.locator(".modal.show .rms-tender", { hasText: "Cash" })
					.first();
				if (await cash.count().catch(() => 0)) await clip.click(cash, { settle: 900 });
				await clip.say("Select Exact when the guest gives the right money.");
				const exact = clip.page.locator(".modal.show .rms-quick-exact").first();
				if (await exact.count().catch(() => 0)) await clip.click(exact, { settle: 1100 });
				await clip.say("The change due is worked out for you.");
				await clip
					.point(".modal.show .rms-change, .modal.show [data-fieldname='change_html']")
					.catch(() => {});
				await clip.say("Select Take Payment.");
				await clip.click(".modal.show .btn-primary", { settle: 4000 });
				await clip.page.waitForTimeout(2500);
				await clip.note("The invoice number is confirmed and the receipt is offered.");
				await clip.pause(2000);
				await closeDialog(clip.page).catch(() => {});
			},
		},
		{
			id: "pay-keypad",
			title: "Use the keypad and quick amounts",
			roles: ["Cashier"],
			summary: "Enter tendered cash without the on-screen keyboard.",
			steps: [
				"In the payment dialog, select the tender you are entering against.",
				"Tap the amount on the **keypad**.",
				"Or use a **quick amount** — the common notes, plus **Exact** for the bill total.",
				"**C** clears the entry and starts again.",
			],
			notes: [
				"On a touch terminal this is the single biggest speed win on the screen. The keypad exists because cashiers were opening the operating system's on-screen keyboard for every sale.",
			],
			record: async (clip) => {
				await counterCart(clip, 2);
				await clip.click(".rms-pay", { settle: 2200 });
				await waitDialog(clip.page, "Payment");
				await clip.say("Select the tender you are entering against.");
				const cash = clip.page
					.locator(".modal.show .rms-tender", { hasText: "Cash" })
					.first();
				if (await cash.count().catch(() => 0)) await clip.click(cash, { settle: 800 });
				await clip.say("Tap the amount on the keypad.");
				for (const k of ["1", "0", "0", "0"]) {
					const key = clip.page
						.locator(".modal.show .rms-key", { hasText: new RegExp(`^${k}$`) })
						.first();
					if (await key.count().catch(() => 0)) await clip.click(key, { settle: 260 });
				}
				await clip.say("C clears the entry and starts again.");
				const clear = clip.page.locator(".modal.show .rms-key-clear").first();
				if (await clear.count().catch(() => 0)) await clip.click(clear, { settle: 900 });
				await clip.say("Or use a quick amount — the common notes, plus Exact.");
				await clip.point(".modal.show .rms-quick-col").catch(() => {});
				await clip.pause(1200);
				await closeDialog(clip.page);
			},
		},
		{
			id: "pay-split-tender",
			title: "Split across two payment methods",
			roles: ["Cashier"],
			summary: "Part cash, part card, on one bill.",
			steps: [
				"Open the payment dialog as usual.",
				"Enter the cash amount against **Cash**.",
				"Enter the remainder against the card tender.",
				"The dialog will not settle until the amounts cover the bill.",
				"Select **Take Payment**. Both tenders are recorded against the one invoice.",
			],
			notes: [
				"This is one invoice with two payment lines — not two sales. Splitting the *bill* between guests is a different action; see **Split a bill**.",
			],
			record: async (clip) => {
				await counterCart(clip, 2);
				await clip.click(".rms-pay", { settle: 2200 });
				await waitDialog(clip.page, "Payment");
				await clip.say("Each tender has its own amount field.");
				await clip.point(".modal.show .rms-tender-tiles").catch(() => {});
				const fields = clip.page.locator(".modal.show input[data-fieldname^='pay_']");
				const n = await fields.count().catch(() => 0);
				if (n >= 2) {
					await clip.say("Enter the cash the guest handed over.");
					await clip.type(fields.nth(0), "500");
					await clip.say("Enter the remainder against the card.");
					await clip.type(fields.nth(1), "200");
					await clip.note("Both tenders are recorded against the one invoice.");
				} else {
					await clip.note("Only one tender is configured at this outlet.");
				}
				await clip.pause(1400);
				await closeDialog(clip.page);
			},
		},
		{
			id: "redeem-loyalty",
			title: "Redeem loyalty points",
			roles: ["Cashier"],
			summary: "Put a member's points against the bill.",
			steps: [
				"Attach the guest to the bill **before** opening payment.",
				"Open the payment dialog. A **Redeem Points** field appears with the balance and the cap for this bill.",
				"Enter the points to redeem. The amount owed falls.",
				"Enter any remaining balance against a tender and select **Take Payment**.",
			],
			notes: [
				"The field only appears for a guest who is enrolled and has redeemable points. No field means no points — not a fault.",
				"Points can cover a bill outright, in which case there is no tender at all.",
			],
			record: async (clip) => {
				await counterCart(clip, 2);
				await clip.say("Attach the guest before opening payment.");
				await clip.point(".rms-pick-guest");
				await clip.click(".rms-pay", { settle: 2200 });
				await waitDialog(clip.page, "Payment");
				const redeem = clip.page.locator(
					".modal.show input[data-fieldname='redeem_points']",
				);
				if (await redeem.count().catch(() => 0)) {
					await clip.say("Redeem Points shows the balance and the cap for this bill.");
					await clip.type(redeem, "50");
					await clip.note("The amount owed falls by the value of the points.");
				} else {
					await clip.note(
						"No Redeem Points field means this bill has no enrolled guest attached.",
					);
				}
				await clip.pause(1600);
				await closeDialog(clip.page);
			},
		},
		{
			id: "print-receipt",
			title: "Print the receipt",
			roles: ["Cashier"],
			summary: "Give the guest their paper, or print it again.",
			steps: [
				"After **Take Payment**, the confirmation offers **Print Receipt**.",
				"Select it to send the slip to the till printer.",
				"**Print Again** reprints the same receipt if the paper jammed or the guest wants a second copy.",
			],
			notes: [
				"Receipts print server-side over the network to the printer configured for this outlet. If nothing comes out, the bench cannot reach the printer's address — that is a setup problem, not a till problem. See OPERATIONS §7.",
				"Item names print in English. No thermal printer code page carries Bengali or Devanagari script.",
			],
			record: async (clip) => {
				await counterCart(clip, 1);
				await clip.click(".rms-pay", { settle: 2000 });
				await waitDialog(clip.page, "Payment");
				const exact = clip.page.locator(".modal.show .rms-quick-exact").first();
				if (await exact.count().catch(() => 0)) await clip.click(exact, { settle: 800 });
				await clip.say("Select Take Payment to post the sale.");
				await clip.click(".modal.show .btn-primary", { settle: 4200 });
				await clip.page.waitForTimeout(2200);
				await clip.say("The confirmation offers Print Receipt.");
				await clip.point(".modal.show .btn-primary").catch(() => {});
				await clip.note("Print Again reprints the same slip if the paper jammed.");
				await clip.pause(1800);
				await closeDialog(clip.page).catch(() => {});
			},
		},
		{
			id: "split-bill",
			title: "Split a bill between guests",
			roles: ["Cashier", "Waiter"],
			summary: "Move some lines onto their own bill, so each party pays separately.",
			steps: [
				"Open the seated bill from **Active Orders** or the floor plan.",
				"Select **Split**.",
				"Tick the lines moving onto the new bill.",
				"Select **Split**. A new bill number is created for those lines; the rest stay on the original.",
				"Each bill is then paid on its own.",
			],
			notes: [
				"**A split makes a second bill, not a part-payment.** Both settle to their own invoice. There is deliberately no half-paid order anywhere in the system — cash against an unposted document is the one thing this will not do.",
				"The table is only released when the **last** of the sibling bills is paid.",
				"A split share has no offline path. Split bills need the server.",
			],
			record: async (clip) => {
				await gotoDesk(clip, "rms-pos", ".rms-pos-shell");
				await ensureShift(clip.page);
				await makeOrder(clip.page);
				await clip.page.goto(`${BASE}/desk/rms-orders`, { waitUntil: "domcontentloaded" });
				await clip.page.waitForSelector(".rms-orders-board", { timeout: 45000 });
				await clip.page.waitForTimeout(1600);
				await clip.say("Open the seated bill from Active Orders.");
				await clip.say("Select Split on the bill's card.");
				await clip.click(".rms-order-split", { settle: 2400 });
				await waitDialog(clip.page, "Split").catch(() => {});
				await clip.say("Tick the lines moving onto the new bill.");
				const rows = clip.page.locator(".modal.show input[type=checkbox]");
				if (await rows.count().catch(() => 0))
					await clip.click(rows.first(), { settle: 900 });
				await clip.note("Select Split — the ticked lines become a bill of their own.");
				await clip.pause(1600);
				await closeDialog(clip.page);
			},
		},
		{
			id: "void-item",
			title: "Void a line that was already cooked",
			roles: ["Manager", "Cashier"],
			summary: "Take a fired dish off the bill, with a reason on the record.",
			steps: [
				"Open the bill and find the line that has already been sent.",
				"Void the line and choose a reason.",
				"The line stays on the order, marked void, and drops out of the total.",
			],
			notes: [
				"**A void is audited; clearing an un-sent cart is not.** Every void lands in the *RMS Void and Discount Audit* report with the reason and the name of whoever did it.",
				"Voiding does not un-cook the food or reverse the stock movement. The ingredients were issued when the dish was fired.",
			],
			record: async (clip) => {
				await gotoDesk(clip, "rms-pos", ".rms-pos-shell");
				await ensureShift(clip.page);
				await makeOrder(clip.page);
				await clip.page.goto(`${BASE}/desk/rms-orders`, { waitUntil: "domcontentloaded" });
				await clip.page.waitForSelector(".rms-orders-board", { timeout: 45000 });
				await clip.page.waitForTimeout(1600);
				await clip.say("Open the bill carrying the line to be voided.");
				await clip.point(".rms-order-card");
				await clip.note("A void asks for a reason, and the reason is kept.");
				await clip.pause(1600);
				await clip.note("Every void appears in the Void and Discount Audit report.");
				await clip.pause(1600);
			},
		},
	],
};
