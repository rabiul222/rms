import { BASE, USER, PASS, OUTLET, gotoDesk } from "../lib.mjs";

export default {
	id: "start",
	title: "Getting started",
	blurb:
		"Signing in, finding the restaurant screens, and telling the terminal which outlet " +
		"it is standing in. Everything else in this manual assumes these three.",
	actions: [
		{
			id: "sign-in",
			title: "Sign in",
			roles: ["Everyone"],
			summary: "Reach the Desk with the account your manager issued you.",
			steps: [
				"Open the restaurant's address in the browser. If you land anywhere other than the login form, you are already signed in.",
				"Type your email address and password.",
				"Select **Login**. You arrive on the Desk home screen.",
			],
			notes: [
				"Each person signs in as themselves, not as a shared terminal account. Shift takings, voids and discounts are all recorded against the name that is signed in, so a shared login makes the Z report unauditable.",
			],
			fresh: true,
			record: async (clip) => {
				await clip.page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
				await clip.page.waitForTimeout(700);
				await clip.say("Open the restaurant's address. This is the sign-in screen.");
				await clip.say("Enter the address and password your manager issued.");
				await clip.type("#login_email", USER);
				await clip.type("#login_password", PASS, { delay: 40 });
				await clip.say("Select Login.");
				await clip.click("button.btn-login, .btn-login, button[type=submit]", {
					settle: 2500,
				});
				await clip.page.waitForURL(/\/(app|desk)/, { timeout: 30000 });
				await clip.page.waitForTimeout(1500);
				await clip.note("You arrive on the Desk home screen.");
			},
		},
		{
			id: "open-workspace",
			title: "Open the restaurant screens",
			roles: ["Everyone"],
			summary: "Find the POS, floor plan, kitchen board and everything else from Desk home.",
			steps: [
				"On the Desk home screen, select the **RMS** tile.",
				"The RMS workspace lists every screen, grouped by job: Operations, Floor & Tables, Front of House, Setup, Staff, Costing, Menu and Reports.",
				"Select any link to open that screen. Your browser's back button returns you here.",
			],
			notes: [
				"The four screens you will live in — POS, Floor Plan, Kitchen Display and Active Orders — are also reachable directly at `/desk/rms-pos`, `/desk/rms-floor`, `/desk/rms-kds` and `/desk/rms-orders`. Bookmark the one your role uses on that terminal.",
			],
			record: async (clip) => {
				await clip.page.goto(`${BASE}/desk`, { waitUntil: "domcontentloaded" });
				await clip.page.waitForTimeout(2200);
				await clip.say("The Desk home screen. Restaurant work lives behind the RMS tile.");
				const tile = clip.page
					.locator("a, .case-card, .desktop-icon", { hasText: /^\s*RMS\s*$/ })
					.first();
				if (await tile.count().catch(() => 0)) {
					await clip.click(tile, { settle: 2500 });
				} else {
					await clip.page.goto(`${BASE}/desk/rms`, { waitUntil: "domcontentloaded" });
					await clip.page.waitForTimeout(2200);
				}
				await clip.note("The RMS workspace: every screen, grouped by the job it does.");
				await clip.say("Operations, Floor & Tables and Front of House run the service.");
				await clip.page.mouse.wheel(0, 420);
				await clip.page.waitForTimeout(1100);
				await clip.say("Setup, Staff, Costing, Menu and Reports are the back office.");
				await clip.page.mouse.wheel(0, 420);
				await clip.page.waitForTimeout(1400);
			},
		},
		{
			id: "switch-outlet",
			title: "Switch outlet",
			roles: ["Manager", "Cashier"],
			summary: "Point a screen at a different branch.",
			steps: [
				"Open any of the four restaurant screens.",
				"Select the outlet name in the top-left of the screen body.",
				"Choose the branch you are working in. The menu, tables, tickets and takings all reload for that outlet.",
			],
			notes: [
				"**When the site has only one outlet there is no picker** — the name is shown as plain text instead, because one outlet is not a choice. That is correct behaviour, not a broken control.",
				"Outlet is the boundary for everything: a shift, an order, a table and a ticket all belong to exactly one. Taking an order against the wrong branch posts the sale and the stock movement to the wrong company warehouse.",
			],
			record: async (clip) => {
				await gotoDesk(clip, "rms-pos", ".rms-pos-shell");
				await clip.say("Every restaurant screen names its outlet in the top-left.");
				await clip.point(".rms-outlet-picker, .rms-outlet-name");
				const select = clip.page
					.locator(".rms-outlet-picker select, .page-form select")
					.first();
				if (await select.count().catch(() => 0)) {
					await clip.say("Select it to move the terminal to another branch.");
					await clip.click(select, { settle: 900 });
					await clip.note("The menu, tables and takings all reload for that outlet.");
					await select.selectOption({ label: OUTLET }).catch(() => {});
					await clip.page.waitForTimeout(1600);
				} else {
					await clip.note(
						"With a single outlet there is no picker — the name is shown as plain text.",
					);
				}
			},
		},
	],
};
