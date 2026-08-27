import { gotoDesk } from "../lib.mjs";
import { ensureShift, waitDialog, closeDialog } from "../helpers.mjs";

/** Build a counter sale ready to settle, then take the network away. */
async function armed(clip) {
	await gotoDesk(clip, "rms-pos", ".rms-pos-shell");
	await ensureShift(clip.page);
	await clip.page.waitForSelector(".rms-item-card", { timeout: 30000 });
	const counter = clip.page.locator(".rms-order-type", { hasText: "Counter" }).first();
	if (await counter.count().catch(() => 0)) {
		await counter.click();
		await clip.page.waitForTimeout(800);
	}
	await clip.page.locator(".rms-item-card").nth(3).click();
	await clip.page.waitForTimeout(400);
	await clip.page.locator(".rms-item-card").nth(5).click();
	await clip.page.waitForTimeout(600);
}

export default {
	id: "offline",
	title: "When the network drops",
	blurb:
		"Service does not stop because the uplink did. A loaded till keeps taking orders, " +
		"queues them on the terminal, gives the guest paper, and posts everything when the " +
		"connection returns.",
	actions: [
		{
			id: "offline-take-order",
			title: "Take an order with no connection",
			roles: ["Cashier"],
			summary: "Keep selling while the network is down.",
			steps: [
				"Carry on exactly as normal — build the bill and take payment.",
				"When the connection is gone, the till shows **Offline** with a count of what is queued.",
				"The sale is stored on this terminal, with its tender.",
				"The guest is given a provisional slip.",
			],
			notes: [
				"**Do not reload the page while offline.** A loaded till keeps working, but a hard refresh cannot fetch the app again and gives a blank screen. This is the single most important rule during an outage.",
				"Offline orders are **not** stock- or price-checked until they post. A dish sold offline that had run out will still post when the connection returns.",
			],
			record: async (clip) => {
				await armed(clip);
				await clip.say("Build the bill exactly as normal.");
				await clip.point(".rms-cart-lines");
				await clip.say("Now the network drops.");
				await clip.context.setOffline(true);
				await clip.pause(1200);
				await clip.say("Take payment as usual — the till does not stop.");
				await clip.click(".rms-pay", { settle: 2200 });
				await waitDialog(clip.page, "Payment").catch(() => {});
				const exact = clip.page.locator(".modal.show .rms-quick-exact").first();
				if (await exact.count().catch(() => 0)) await clip.click(exact, { settle: 700 });
				await clip.click(".modal.show .btn-primary", { settle: 4500 }).catch(() => {});
				await clip.page.waitForTimeout(2500);
				await clip.note("The sale is queued on this terminal and the guest gets paper.");
				await clip.pause(2200);
				await closeDialog(clip.page).catch(() => {});
				await clip.note("The toolbar shows Offline, with the number of queued sales.");
				await clip.point(".rms-pos-toolbar");
				await clip.context.setOffline(false);
			},
		},
		{
			id: "offline-receipt",
			title: "The provisional receipt",
			roles: ["Cashier"],
			summary: "What the guest is handed when there is no invoice number yet.",
			steps: [
				"A slip prints as soon as the offline sale is taken.",
				"It is marked **PROVISIONAL / NOT A TAX INVOICE**.",
				"It carries the sale's reference key instead of an invoice number, because none exists yet.",
				"When the sale posts, the real receipt can be printed.",
			],
			notes: [
				"A guest who pays during an outage still gets paper — that is the point. The slip is proof of payment, not a tax document.",
				"The slip is printed by the browser, not the thermal printer's own command set. With the server unreachable there is no other route to paper.",
			],
			record: async (clip) => {
				await armed(clip);
				await clip.say("A slip prints as soon as the offline sale is taken.");
				await clip.pause(1400);
				await clip.say("It is marked PROVISIONAL — NOT A TAX INVOICE.");
				await clip.pause(1600);
				await clip.say("It carries the sale's reference key, not an invoice number.");
				await clip.pause(1600);
				await clip.note("When the sale posts, the real receipt can be printed.");
				await clip.pause(1600);
			},
		},
		{
			id: "offline-sync",
			title: "Post the queued sales",
			roles: ["Cashier"],
			summary: "What happens when the connection comes back.",
			steps: [
				"Reconnect the terminal.",
				"The queued sales post themselves, in the order they were taken.",
				"The **Offline** marker clears once the queue is empty.",
				"Each sale's real invoice is now available, and the full receipt can be printed.",
			],
			notes: [
				"Replaying is safe to repeat. Every queued sale carries a key that stops it posting twice, so a sync that half-finished can simply be run again.",
				"If a queued sale fails a genuine business check on the way in — not a network fault — it stays in the queue and is reported rather than silently dropped.",
			],
			record: async (clip) => {
				await gotoDesk(clip, "rms-pos", ".rms-pos-shell");
				await ensureShift(clip.page);
				await clip.say("The terminal reconnects.");
				await clip.context.setOffline(true);
				await clip.pause(900);
				await clip.context.setOffline(false);
				await clip.pause(1600);
				await clip.say("Queued sales post themselves, in the order they were taken.");
				await clip.pause(1800);
				await clip.say("The Offline marker clears once the queue is empty.");
				await clip.point(".rms-pos-toolbar");
				await clip.note(
					"The real invoice is now available, and the full receipt can be printed.",
				);
				await clip.pause(1600);
			},
		},
	],
};
