import { BASE } from "../lib.mjs";

/** Back-office screens are ordinary Frappe forms, so they are all filmed the same way:
 *  land on the list, open a blank form, walk the fields that matter, and stop before
 *  saving. The manual documents what to fill in, not how to press Save. */
async function form(clip, slug, ready = ".form-layout, .frappe-control") {
	await clip.page.goto(`${BASE}/app/${slug}/new`, { waitUntil: "domcontentloaded" });
	await clip.page.waitForSelector(ready, { timeout: 45000 });
	await clip.page.waitForTimeout(1600);
}

/** An empty list renders neither `.list-row-container` nor, on some doctypes, `.no-result`
 *  — it renders an empty-state block instead. Waiting on those two alone timed out on the
 *  staff shift list purely because the demo site had no rows in it. */
async function list(clip, slug) {
	await clip.page.goto(`${BASE}/app/${slug}`, { waitUntil: "domcontentloaded" });
	await clip.page
		.waitForSelector(".list-row-container, .no-result, .empty-state, .msg-box, .result", {
			timeout: 45000,
		})
		.catch(() => {});
	await clip.page.waitForTimeout(1800);
}

export default {
	id: "setup",
	title: "Setting the restaurant up",
	blurb:
		"The back office: outlets, rooms, tables, stations, recipes, menu prices and printers. " +
		"Most of this is done once, by a manager, before the doors open.",
	actions: [
		{
			id: "create-outlet",
			title: "Create an outlet",
			roles: ["Manager"],
			summary: "The branch itself — the boundary everything else hangs off.",
			steps: [
				"Open **RMS Restaurant Outlet** and create a new one.",
				"Name the outlet and choose its **company**.",
				"Set the **warehouse** stock is issued from, and the **POS profile** that governs tender and taxes.",
				"Set the currency and, if you levy one, the service charge and the account it posts to.",
				"Save.",
			],
			notes: [
				"**An outlet that applies a service charge must name the account it posts to.** Without it, every settlement fails at the last step with an error that names neither the outlet nor the charge.",
				"The outlet is the tenancy boundary: tables, shifts, orders and tickets all belong to exactly one, and staff only see the outlets they are permitted.",
			],
			record: async (clip) => {
				await form(clip, "rms-restaurant-outlet");
				await clip.say("Name the outlet and choose its company.");
				await clip
					.type("input[data-fieldname='outlet_name']", "Riverside Grill")
					.catch(() => {});
				await clip.say("Set the warehouse stock is issued from.");
				await clip.point("[data-fieldname='warehouse']").catch(() => {});
				await clip.say("Set the POS profile that governs tender and taxes.");
				await clip.point("[data-fieldname='pos_profile']").catch(() => {});
				await clip.note(
					"If you levy a service charge, it must name the account it posts to.",
				);
				await clip.pause(1900);
			},
		},
		{
			id: "create-area-and-table",
			title: "Add a room and its tables",
			roles: ["Manager"],
			summary: "Describe the floor so the floor plan can draw it.",
			steps: [
				"Create an **RMS Floor Area** for each room — main room, terrace, private dining.",
				"Create an **RMS Dining Table** for each table, giving it a number, its seats and its area.",
				"Open the floor plan and use **Arrange** to drag the tables into their real positions.",
			],
			notes: [
				"Table numbers are what staff say out loud. Match the numbers already painted on the tables rather than inventing a new scheme.",
			],
			record: async (clip) => {
				await form(clip, "rms-floor-area");
				await clip.say("A floor area is one room — main room, terrace, private dining.");
				await clip.type("input[data-fieldname='area_name']", "Terrace").catch(() => {});
				await clip.pause(1200);
				await form(clip, "rms-dining-table");
				await clip.say("A dining table carries its number, its seats and its area.");
				await clip.type("input[data-fieldname='table_number']", "T21").catch(() => {});
				await clip.point("[data-fieldname='seating_capacity']").catch(() => {});
				await clip.note("Then arrange them on the floor plan to match the real room.");
				await clip.pause(1700);
			},
		},
		{
			id: "create-station",
			title: "Set up a kitchen station",
			roles: ["Manager"],
			summary: "Decide which dishes appear on which kitchen screen.",
			steps: [
				"Create an **RMS KDS Station** — grill, fry, bar, cold.",
				"Add the **item groups** that station cooks.",
				"Save. Tickets for dishes in those groups now appear on that station's board.",
			],
			notes: [
				"A dish whose item group belongs to no station appears on **every** board. That is the safe failure — better every chef sees it than none do — but it is untidy, so cover the whole menu.",
			],
			record: async (clip) => {
				await form(clip, "rms-kds-station");
				await clip.say("Name the station — grill, fry, bar, cold.");
				await clip.type("input[data-fieldname='station_name']", "Grill").catch(() => {});
				await clip.say("Add the item groups this station cooks.");
				await clip.point("[data-fieldname='item_groups']").catch(() => {});
				await clip.note("A dish in no station's groups appears on every board.");
				await clip.pause(1800);
			},
		},
		{
			id: "create-recipe",
			title: "Write a recipe",
			roles: ["Manager"],
			summary: "Tell the system what a dish consumes, so stock and food cost follow sales.",
			steps: [
				"Create an **RMS Recipe** for the menu item.",
				"Add each ingredient with the quantity one portion uses.",
				"Set a **wastage percentage** where trim and spill are real.",
				"Save. Selling the dish now issues its ingredients from the outlet's warehouse.",
			],
			notes: [
				"**No recipe means no stock movement and no food cost.** The dish still sells; it just never depletes anything, and it shows as pure margin in menu engineering. That is the most common reason variance reports look wrong.",
				"Wastage is applied on top of the recipe quantity, so enter the yield, not the purchase weight.",
			],
			record: async (clip) => {
				await form(clip, "rms-recipe");
				await clip.say("A recipe belongs to one menu item.");
				await clip.point("[data-fieldname='item']").catch(() => {});
				await clip.say("Add each ingredient with the quantity one portion uses.");
				await clip.point("[data-fieldname='ingredients']").catch(() => {});
				await clip.say("Set a wastage percentage where trim and spill are real.");
				await clip.point("[data-fieldname='wastage_percentage']").catch(() => {});
				await clip.note("Without a recipe, a dish sells but never depletes stock.");
				await clip.pause(1900);
			},
		},
		{
			id: "menu-and-price",
			title: "Put a dish on the menu",
			roles: ["Manager"],
			summary: "The item, its group, its picture and its price.",
			steps: [
				"Create the dish as an **Item**, in the item group that decides its kitchen station.",
				"Attach a picture — the POS grid is much faster to work with photographs than initials.",
				"Create an **Item Price** against the price list the outlet uses.",
				"The dish appears in the POS menu grid immediately.",
			],
			notes: [
				"**A dish with no price on the outlet's price list will not appear on the till.** It is the first thing to check when a new item is missing from the grid.",
				"Item group does double duty: it groups the menu on the till *and* routes the ticket to a kitchen station.",
			],
			record: async (clip) => {
				await list(clip, "item");
				await clip.say("Dishes are Items, grouped by course.");
				await clip.pause(1400);
				await clip.say("The item group also decides which kitchen station cooks it.");
				await clip.pause(1500);
				await list(clip, "item-price");
				await clip.say(
					"The price lives on an Item Price against the outlet's price list.",
				);
				await clip.pause(1500);
				await clip.note("No price on that list means the dish never appears on the till.");
				await clip.pause(1700);
			},
		},
		{
			id: "create-printer",
			title: "Add a printer",
			roles: ["Manager"],
			summary: "Point receipts and kitchen chits at real hardware.",
			steps: [
				"Create an **RMS Printer** for the outlet.",
				"Give it the printer's **network address** and its purpose — receipt or kitchen.",
				"For a kitchen printer, name the station it stands at.",
				"Set the character code page the printer is switched to.",
				"Save.",
			],
			notes: [
				"**The server must be able to reach the printer's address.** Printing is done by the server over the network, not by the browser — so a site hosted away from the restaurant cannot print at all, and the only symptom is a timeout in the error log.",
				"Exactly one active printer is allowed per role at an outlet. A second is refused at save, which also means two tills in one outlet is not supported.",
				"Bengali and Devanagari cannot be printed. Thermal printers have no code page for those scripts, so printed dish names must be in English.",
			],
			record: async (clip) => {
				await form(clip, "rms-printer");
				await clip.say("A printer belongs to one outlet and one purpose.");
				await clip.point("[data-fieldname='outlet']").catch(() => {});
				await clip.say("Give it the printer's network address.");
				await clip
					.point("[data-fieldname='host'], [data-fieldname='ip_address']")
					.catch(() => {});
				await clip.say("A kitchen printer also names the station it stands at.");
				await clip.point("[data-fieldname='station']").catch(() => {});
				await clip.note(
					"The server — not the browser — must be able to reach that address.",
				);
				await clip.pause(1900);
			},
		},
		{
			id: "staff-and-tips",
			title: "Staff shifts and the tip pool",
			roles: ["Manager"],
			summary: "Recorded hours, and sharing the tips out against them.",
			steps: [
				"**RMS Staff Shift** holds each clock-in and clock-out, with the hourly rate that applied.",
				"Create an **RMS Tip Pool** for the period you are sharing out.",
				"Distribute it. Each person's share is worked out from the hours they were on.",
			],
			notes: [
				"RMS records hours and shares tips. It deliberately does **not** run payroll, attendance or leave — a site that needs those installs an HR app alongside.",
			],
			record: async (clip) => {
				await list(clip, "rms-staff-shift");
				await clip.say("Staff shifts hold each clock-in, with the rate that applied.");
				await clip.pause(1600);
				await list(clip, "rms-tip-pool");
				await clip.say("A tip pool covers the period you are sharing out.");
				await clip.pause(1500);
				await clip.note("Shares are worked out from the hours each person was on.");
				await clip.pause(1600);
			},
		},
	],
};
