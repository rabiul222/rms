/**
 * Drives the RMS POS in a real browser: log in, open a shift, build an order,
 * fire it to the kitchen, take payment, then check the KDS and floor plan.
 *
 * Exits non-zero on the first failed expectation, so it can gate CI later.
 */
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";

const BASE = process.env.RMS_BASE || "http://localhost:8005";
const USER = process.env.RMS_USER || "Administrator";
const PASS = process.env.RMS_PASS || "admin";
const OUTLET = process.env.RMS_OUTLET || "_RMS Test Bistro";
const MEMBER = process.env.RMS_MEMBER || "_RMS Test Member";

//: Currency inputs render with symbols and thousands separators ("৳ 1,250.00").
const parseCurrency = (text) => parseFloat(String(text).replace(/[^\d.-]/g, "")) || 0;
const SHOTS = "shots";

mkdirSync(SHOTS, { recursive: true });

let step = 0;
const log = (msg) => console.log(`  ${String(++step).padStart(2, "0")}. ${msg}`);
const fail = (msg) => {
	console.error(`\n  FAILED: ${msg}`);
	process.exitCode = 1;
	throw new Error(msg);
};

async function shot(page, name) {
	await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false });
}

/** Submitted Sales Invoices, as the server sees them — the only proof a queued
 *  sale actually posted rather than merely leaving the outbox. */
async function countInvoices(page) {
	return page.evaluate(async () => {
		const r = await frappe.call({
			method: "frappe.client.get_count",
			args: { doctype: "Sales Invoice", filters: { docstatus: 1 } },
		});
		return r.message;
	});
}

/** Frappe renders dialogs async; wait for the one carrying `title`.
 *  On timeout, report what actually is on screen — a silent wait failure tells
 *  you nothing, and the real cause is usually an error dialog you did not expect. */
async function dialog(page, title) {
	const d = page.locator(".modal.show", { hasText: title }).last();
	try {
		await d.waitFor({ state: "visible", timeout: 15000 });
	} catch (e) {
		const modals = await page
			.locator(".modal.show")
			.allInnerTexts()
			.catch(() => []);
		console.error(`\n  Expected a "${title}" dialog. Visible modals (${modals.length}):`);
		modals.forEach((m) => console.error(`    --- ${m.replace(/\s+/g, " ").slice(0, 300)}`));
		const alerts = await page
			.locator(".desk-alert, .alert-message, .msgprint")
			.allInnerTexts()
			.catch(() => []);
		if (alerts.length) console.error(`  Alerts: ${alerts.join(" | ").slice(0, 300)}`);
		await page.screenshot({ path: `${SHOTS}/error-${title.replace(/\W+/g, "-")}.png` });
		throw e;
	}
	return d;
}

/** Kitchen tickets raised for one order, as the server counts them.
 *  The delta assertion for adding a round rests on this, so it reads the database
 *  rather than the KDS screen, which filters by station and by live status. */
async function ticketCount(page, order) {
	return page.evaluate(async (name) => {
		const r = await frappe.call({
			method: "frappe.client.get_count",
			args: { doctype: "RMS KDS Ticket", filters: { order: name } },
		});
		return r.message;
	}, order);
}

async function billTotal(page, order) {
	return page.evaluate(async (name) => {
		const r = await frappe.call({
			method: "rms.api.pos.get_order_for_payment",
			args: { order: name },
		});
		return r.message.grand_total;
	}, order);
}

/** The outlet whichever RMS controller this page hung on its wrapper is showing.
 *
 * The single source of truth for "which restaurant am I looking at", and the only one
 * that exists on every screen regardless of how the picker is drawn.
 */
async function currentOutlet(target) {
	return target.evaluate(() => {
		const wrapper = window.cur_page && cur_page.page;
		const controller =
			wrapper &&
			(wrapper.rms_pos || wrapper.rms_floor || wrapper.rms_kds || wrapper.rms_orders);
		return controller ? controller.outlet : null;
	});
}

/** Put a screen on the test outlet, however that screen happens to offer the choice.
 *
 * **All four React screens draw no `<select>` when the site has one outlet** — one outlet
 * is not a choice, so the name renders as the screen's title instead (see `OutletTitle` in
 * rms_pos.bundle.jsx and the `outlets.length > 1` guards in the other three). Both shapes
 * are correct product behaviour, so the suite adapts to them rather than the reverse.
 *
 * This is exactly where local and CI diverge, and it is worth knowing before debugging a
 * timeout here: a dev bench carries the demo data's outlets *and* the test bistro, so the
 * select is there; CI seeds only `rms.tests.seed_demo.seed`, which creates one, so it is
 * not. A suite that waits unconditionally for the select passes on a laptop and hangs in CI.
 */
async function selectOutlet(target) {
	// Wait for `load_outlets` to have finished, either way — a missing select means
	// "one outlet" only once the controller has actually loaded them.
	await target.waitForFunction(
		() => {
			const wrapper = window.cur_page && cur_page.page;
			const controller =
				wrapper &&
				(wrapper.rms_pos || wrapper.rms_floor || wrapper.rms_kds || wrapper.rms_orders);
			return !!(controller && controller.outlet);
		},
		null,
		{ timeout: 30000 }
	);

	const picker = target.locator('select[data-fieldname="outlet"]');
	if (await picker.count()) {
		await picker.waitFor({ state: "visible", timeout: 20000 });
		// Re-selected unconditionally. Comparing against the current value first would
		// skip a redundant re-render, but it also makes the page's state depend on which
		// outlet happened to sort first — the thing this helper exists to stop mattering.
		await picker.selectOption(OUTLET);
		await target.waitForTimeout(1500);
		return;
	}

	// Single-outlet site: the screen is already on it, but prove it rather than assume.
	// Landing on the wrong restaurant does not look like a lost filter — it looks like a
	// page bug, because the symptom is a correctly disabled button.
	const current = await currentOutlet(target);
	if (current !== OUTLET) {
		fail(
			`screen is on outlet "${current}", not "${OUTLET}", and offers no picker to change it`
		);
	}
	await target.waitForTimeout(1500);
}

/** Open a Desk page and put it on the test outlet.
 *
 * Navigating is not enough. A fresh page defaults to whichever outlet sorts first, and
 * once the site has a second outlet that is not necessarily the one with the open shift.
 * Getting this wrong does not look like a lost outlet — it looks like a page bug, because
 * the symptom is a correctly disabled button: Send to Kitchen at one point in the run and
 * Pay at another. Both cost a debugging round before the cause was obvious, so every
 * navigation goes through here rather than being spelled out at each call site.
 */
async function gotoOutletPage(target, route, shell) {
	await target.goto(`${BASE}${route}`, { waitUntil: "domcontentloaded" });
	await target.waitForSelector(shell, { timeout: 30000 });
	await selectOutlet(target);
}

/** Use the system Chrome: the cached Playwright build does not match this version.
 *  HEADED by default so a human can watch; set RMS_HEADLESS=1 for CI. */
async function launch() {
	const opts = {
		headless: process.env.RMS_HEADLESS === "1",
		slowMo: process.env.RMS_HEADLESS === "1" ? 0 : 350,
	};
	try {
		return await chromium.launch({ channel: "chrome", ...opts });
	} catch {
		return await chromium.launch(opts);
	}
}

/** Wait for the POS shell, and on timeout say why rather than just how long.
 *
 * A bare `waitForSelector` failure names a selector and a duration, which is almost
 * nothing: the page may have 403'd, the JS may never have loaded, or the app may have
 * thrown before building the shell. Those need different fixes and look identical from
 * the outside. This is the same reasoning as `dialog()` below — the first CI run of this
 * suite failed here and the log could not distinguish any of them.
 */
async function waitForShell(page, errors) {
	// This is the first desk page of the run, so it pays for the entire Frappe bundle
	// against a cold browser cache. On a CI runner that is a different order of magnitude
	// from a warm laptop, and 30s was not enough — generous here costs nothing when the
	// page is healthy, because the wait resolves as soon as the shell exists.
	const timeout = parseInt(process.env.RMS_SHELL_TIMEOUT || "90000", 10);
	try {
		await page.waitForSelector(".rms-pos-shell", { timeout });
		return;
	} catch (e) {
		const body = await page
			.locator("body")
			.innerText()
			.catch(() => "(unreadable)");
		const diag = await page
			.evaluate(() => ({
				page_loaded: !!(window.frappe && frappe.pages && frappe.pages["rms-pos"]),
				frappe_present: !!window.frappe,
				user: window.frappe && frappe.session && frappe.session.user,
				shell_nodes: document.querySelectorAll(".rms-pos-shell").length,
			}))
			.catch(() => ({}));

		if (page.url().includes("setup-wizard")) {
			console.error(
				"\n  The Desk redirected to the setup wizard, so the POS page was never loaded.\n" +
					"  frappe.is_setup_complete() reads Installed Application.is_setup_complete for\n" +
					"  BOTH frappe and erpnext; until both are set the router sends every route there.\n" +
					"  Fix: bench --site <site> execute rms.tests.seed_demo.seed"
			);
		}
		console.error("\n  The POS shell never rendered. What the browser actually had:");
		console.error(`    url            ${page.url()}`);
		console.error(`    frappe present ${diag.frappe_present}`);
		console.error(`    session user   ${diag.user}`);
		console.error(`    page js loaded ${diag.page_loaded}`);
		console.error(`    .rms-pos-shell ${diag.shell_nodes} node(s) in the DOM`);
		console.error(`    body text      ${String(body).replace(/\s+/g, " ").slice(0, 400)}`);
		console.error(
			`    console errors ${
				errors.length ? errors.map((x) => x.text).join("\n                   ") : "(none)"
			}`
		);
		await page.screenshot({ path: `${SHOTS}/error-no-pos-shell.png`, fullPage: true });
		throw e;
	}
}

async function run() {
	const browser = await launch();
	const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
	const page = await context.newPage();

	// Errors are tagged with whether the network was deliberately down at the time.
	// Blanket-suppressing connectivity noise would also suppress a genuine break, and
	// this guard has caught one before — so only the offline window gets the exemption.
	let networkDown = false;
	const errors = [];
	const record = (text) => errors.push({ text, offline: networkDown });

	page.on("console", (m) => {
		if (m.type() === "error") record(m.text());
	});
	page.on("pageerror", (e) => record(`pageerror: ${e.message}`));

	try {
		// ---------------------------------------------------------------- login ---
		await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
		await page.fill("#login_email", USER);
		await page.fill("#login_password", PASS);
		await page.click("button.btn-login, .btn-login, button[type=submit]");
		await page.waitForURL(/\/(app|desk)/, { timeout: 30000 });
		log(`logged in as ${USER}`);

		// ------------------------------------------------------------------ POS ---
		await page.goto(`${BASE}/desk/rms-pos`, { waitUntil: "domcontentloaded" });
		await waitForShell(page, errors);
		log("POS page rendered");

		// The outlet is resolved asynchronously once the list returns, and the screen must
		// end up on the right one: page.main.html() used to destroy Frappe's .page-form
		// container, so add_field rendered into a detached node and the picker vanished.
		// `selectOutlet` covers both shapes — see its comment for why a bare wait on the
		// select passes locally and hangs in CI.
		await selectOutlet(page);
		log(`outlet resolved to ${await currentOutlet(page)}`);
		await page.waitForSelector(".rms-item-card", { timeout: 20000 });
		const itemCount = await page.locator(".rms-item-card").count();
		if (itemCount === 0) fail("no menu items rendered");
		log(`outlet selected, ${itemCount} menu items in the grid`);

		// Both screens keep a legacy renderer as a fallback so a bad build leaves a
		// working till rather than a blank one. That safety net is also a trap: the
		// fallback renders a perfectly plausible POS, so counting item cards proves
		// nothing about which renderer drew them. Assert the React root itself —
		// this is what catches a bundle that was renamed, misspelled in
		// `app_include_js`, or never built because `yarn install` did not run.
		if ((await page.locator(".rms-pos-react").count()) === 0) {
			fail("POS fell back to the legacy renderer — the React bundle did not load");
		}
		log("POS is rendering through React");
		await shot(page, "01-pos-loaded");

		// ------------------------------------------------------------- open shift ---
		const openShift = page.locator(".primary-action", { hasText: "Open Shift" });
		if (await openShift.isVisible().catch(() => false)) {
			await openShift.click();
			const d = await dialog(page, "Open Shift");
			await d.locator('input[data-fieldname="opening_float_cash"]').fill("1000");
			await d.locator(".btn-modal-primary").click();
			await page.waitForSelector(".modal.show", { state: "detached", timeout: 20000 });
			log("shift opened with a 1000 float");
		} else {
			log("shift already open");
		}
		await page.waitForTimeout(1500);

		// ------------------------------------------------------------------ cart ---
		const burger = page.locator(".rms-item-card", { hasText: "Burger" }).first();
		await burger.click();
		await burger.click();
		const beer = page.locator(".rms-item-card", { hasText: "Beer" }).first();
		await beer.click();

		await page.waitForSelector(".rms-cart-line", { timeout: 10000 });
		const lines = await page.locator(".rms-cart-line").count();
		if (lines !== 2) fail(`expected 2 cart lines, saw ${lines}`);

		const qty = await page
			.locator(".rms-cart-line")
			.first()
			.locator(".rms-line-qty")
			.innerText();
		if (qty.trim() !== "2") fail(`expected burger qty 2, saw "${qty}"`);
		log(`cart has ${lines} lines, burger qty ${qty.trim()}`);

		const total = await page.locator(".rms-grand b").innerText();
		log(`cart total reads ${total}`);
		await shot(page, "02-cart-built");

		// ------------------------------------------------------- counter service ---
		await page.locator(".rms-order-type", { hasText: "Counter" }).click();
		await page.waitForTimeout(400);

		const payBtn = page.locator(".rms-pay");
		if (await payBtn.isDisabled()) fail("Pay is disabled with a full cart and an open shift");
		log("order type Counter, Pay enabled");

		// ------------------------------------------------------------- loyalty ---
		// A cashier attaches the guest *before* taking money; this is the only path by
		// which points are ever earned, so it has to work from the screen, not just the API.
		await page.locator(".rms-pick-guest").click();
		const guestDialog = await dialog(page, "Guest");
		const guestInput = guestDialog.locator('input[data-fieldname="customer"]');
		await guestInput.fill(MEMBER);
		await page.waitForTimeout(1200);

		// Pick from the awesomplete list rather than pressing Enter: Frappe binds Enter
		// to the dialog's primary action, which submits before the value is committed.
		const suggestion = page.locator(".awesomplete li", { hasText: MEMBER }).first();
		if (await suggestion.isVisible().catch(() => false)) {
			await suggestion.click();
		} else {
			await guestInput.blur();
		}
		await page.waitForTimeout(500);

		if (await guestDialog.isVisible().catch(() => false)) {
			await guestDialog.locator(".btn-modal-primary").first().click();
		}

		await page.waitForSelector(".rms-loyalty-chip", { timeout: 15000 });
		const pointsChip = (await page.locator(".rms-loyalty-chip").innerText()).trim();
		const heldPoints = parseInt(pointsChip, 10);
		if (!heldPoints) fail(`loyalty chip shows no points: "${pointsChip}"`);
		log(`guest attached, loyalty chip reads "${pointsChip}"`);
		await shot(page, "03-guest-attached");

		// ---------------------------------------------------------------- payment ---
		await payBtn.click();
		const payDialog = await dialog(page, "Payment");

		const redeemField = payDialog.locator('input[data-fieldname="redeem_points"]');
		if (!(await redeemField.count())) fail("enrolled guest was offered no redeem field");

		const cashField = payDialog.locator('input[data-fieldname="pay_cash"]');
		const dueBefore = parseCurrency(await cashField.inputValue());

		const REDEEM = 50;
		await redeemField.fill(String(REDEEM));
		await redeemField.blur();
		await page.waitForTimeout(800);

		const dueAfter = parseCurrency(await cashField.inputValue());
		const expected = dueBefore - REDEEM;
		if (Math.abs(dueAfter - expected) > 0.01) {
			fail(
				`redeeming ${REDEEM} pts: cash due went ${dueBefore} -> ${dueAfter}, expected ${expected}`
			);
		}
		log(`redeeming ${REDEEM} pts dropped cash due ${dueBefore} -> ${dueAfter}`);
		await shot(page, "04-payment-dialog");

		await payDialog.locator(".btn-modal-primary", { hasText: "Take Payment" }).click();

		const paid = await dialog(page, "Paid");
		const paidText = await paid.innerText();
		if (!/ACC-SINV-/.test(paidText))
			fail(`no invoice number in the confirmation: ${paidText}`);
		const invoice = paidText.match(/ACC-SINV-[\w-]+/)[0];
		log(`payment settled, invoice ${invoice}`);
		const lastOrderId = await page.evaluate(async (inv) => {
			const r = await frappe.call({
				method: "frappe.client.get_value",
				args: { doctype: "Sales Invoice", filters: { name: inv }, fieldname: "rms_order" },
			});
			return r.message.rms_order;
		}, invoice);
		await shot(page, "05-paid");

		// The UI can look right while nothing reached ERPNext, so confirm the invoice
		// itself carries the redemption and that the guest's balance actually moved.
		const posted = await page.evaluate(async (name) => {
			const r = await frappe.call({
				method: "frappe.client.get_value",
				args: {
					doctype: "Sales Invoice",
					filters: { name },
					fieldname: [
						"loyalty_program",
						"redeem_loyalty_points",
						"loyalty_points",
						"grand_total",
					],
				},
			});
			return r.message;
		}, invoice);

		if (!posted.loyalty_program)
			fail(`invoice ${invoice} accrued nothing: no loyalty_program set`);
		if (!posted.redeem_loyalty_points || posted.loyalty_points !== REDEEM) {
			fail(`invoice ${invoice} did not record the redemption: ${JSON.stringify(posted)}`);
		}
		log(
			`invoice carries program "${posted.loyalty_program}" and ${posted.loyalty_points} pts redeemed`
		);

		// Assert on the ledger, not on the net balance: with a 1-point-per-unit collection
		// rule this same bill *earns* far more than it spends, so the balance legitimately
		// rises. Both entries must exist for the redemption to have really happened.
		const entries = await page.evaluate(async (name) => {
			const r = await frappe.call({
				method: "frappe.client.get_list",
				args: {
					doctype: "Loyalty Point Entry",
					filters: { invoice: name },
					fields: ["loyalty_points", "redeem_against"],
					limit: 0,
				},
			});
			return r.message;
		}, invoice);

		const spent = entries.filter((e) => e.loyalty_points < 0);
		const earned = entries.filter((e) => e.loyalty_points > 0);
		if (!earned.length) fail(`no accrual entry written for ${invoice}`);
		if (!spent.length) fail(`no redemption entry written for ${invoice}`);

		const spentTotal = -spent.reduce((a, e) => a + e.loyalty_points, 0);
		if (spentTotal !== REDEEM)
			fail(`redeemed ${spentTotal} pts in the ledger, expected ${REDEEM}`);
		log(
			`ledger: earned ${earned.reduce((a, e) => a + e.loyalty_points, 0)} pts, ` +
				`spent ${spentTotal} pts against ${invoice}`
		);

		await paid.locator(".modal-header .btn-modal-close, button.close").first().click();
		await page.waitForTimeout(1500);

		// -------------------------------------------------------------------- KDS ---
		await gotoOutletPage(page, "/desk/rms-kds", ".rms-kds-react");
		await page.waitForTimeout(1500);

		const tickets = await page.locator(".rms-ticket").count();
		const stations = await page.locator(".rms-station-chip").count();
		log(`KDS rendered: ${stations} station chips, ${tickets} live tickets`);
		await shot(page, "05-kds");

		if (tickets > 0) {
			const clock = await page.locator(".rms-ticket-clock").first().innerText();
			// M:SS under the hour, H:MM:SS past it. The minutes field is bounded at 59
			// on purpose — an unbounded one printed "1725:52" on a stale ticket.
			if (!/^\d{1,2}:\d{2}(:\d{2})?$/.test(clock.trim()))
				fail(`ticket clock looks wrong: "${clock}"`);
			log(`ticket timer reads ${clock.trim()}`);
		}

		// ------------------------------------------------------------- floor plan ---
		await gotoOutletPage(page, "/desk/rms-floor", ".rms-floor-shell");

		// Poll rather than waitForSelector-then-count. With more than one outlet the
		// page has already drawn the default outlet's tables by the time we switch, so
		// the selector matches immediately, then the re-render empties the canvas and
		// the count lands on zero. Wait for the room to settle instead.
		let tables = 0;
		for (let i = 0; i < 30; i++) {
			await page.waitForTimeout(400);
			const now = await page.locator(".rms-floor-table").count();
			// Settled means the same non-zero count twice running. Checking the select's
			// value instead looked tidier but wedged: if anything blocks the change the
			// loop spins to timeout and reports "no tables", blaming the page for what
			// is really a stuck interaction.
			if (now > 0 && now === tables) break;
			tables = now;
		}
		if (tables === 0) fail("floor plan rendered no tables");
		// Same trap as the POS: the vanilla floor renderer also draws tables.
		if ((await page.locator(".rms-floor-react").count()) === 0) {
			fail("floor plan fell back to the legacy renderer — the React bundle did not load");
		}
		const legend = await page.locator(".rms-legend-item").count();
		log(`floor plan rendered ${tables} tables, ${legend} legend entries`);
		await shot(page, "06-floor");

		// A table action sheet must open and offer something to do.
		await page.locator(".rms-floor-table").first().click();
		const sheet = page.locator(".modal.show").last();
		await sheet.waitFor({ state: "visible", timeout: 15000 });
		const actions = await sheet.locator(".rms-ta").count();
		if (actions === 0) fail("table action sheet offered no actions");
		log(`table action sheet offers ${actions} actions`);
		await shot(page, "07-table-actions");

		// ---------------------------------------------------------- order board ---
		// The strip this replaced used to live on the POS, so a break here is now a
		// break on a page nobody has open by default. Reached the way a cashier reaches
		// it — the chip on the till — because that hand-off carries the outlet through
		// `frappe.route_options`, and getting that wrong lands them on the wrong
		// restaurant's orders without saying so.
		await gotoOutletPage(page, "/desk/rms-pos", ".rms-item-card");
		await page.locator(".rms-active-chip").click();
		await page.waitForSelector(".rms-orders-board", { timeout: 30000 });
		await page.waitForTimeout(2500);
		const boardCards = await page.locator(".rms-order-card").count();
		if (boardCards === 0) fail("Active Orders board rendered no cards");
		// Read the controller, not the select: on a one-outlet site the board draws no
		// picker, and the hand-off through `frappe.route_options` still has to be right.
		const boardOutlet = await currentOutlet(page);
		if (boardOutlet !== OUTLET) {
			fail(`board opened on "${boardOutlet}", not the outlet the till was serving`);
		}
		log(`order board carried the outlet across and listed ${boardCards} orders`);
		await shot(page, "07b-order-board");

		// ------------------------------------------------ bill split (FR-03-003) ---
		// Odoo's model: the share that walks to the till becomes its own order and its own
		// invoice, and the table keeps the remainder.
		//
		// The order is built and fired here rather than borrowed from the board, for two
		// reasons. A borrowed card may hold a single unit, and splitting the whole bill onto
		// the sibling proves nothing about partitioning — the run that caught this reported
		// "remains ৳ 0.00". And firing it first is itself the regression under test: an order
		// sent to the kitchen used to be unreachable from every screen, so it could never be
		// paid and it wedged shift close.
		await gotoOutletPage(page, "/desk/rms-pos", ".rms-item-card");
		const splitBurger = page.locator(".rms-item-card", { hasText: "Burger" }).first();
		await splitBurger.click();
		await splitBurger.click();
		await page.locator(".rms-item-card", { hasText: "Beer" }).first().click();
		await page.waitForSelector(".rms-cart-line", { timeout: 10000 });
		await page.locator(".rms-order-type", { hasText: "Counter" }).click();
		await page.waitForTimeout(400);

		await page.locator(".rms-send-kitchen").click();
		await page.waitForTimeout(2500);
		log("order fired to the kitchen, unpaid — the case that had no way to be settled");

		await page.locator(".rms-active-chip").click();
		await page.waitForSelector(".rms-orders-board", { timeout: 30000 });
		await page.waitForTimeout(2500);

		const splitButtons = page.locator(".rms-order-split");
		if ((await splitButtons.count()) === 0) {
			fail("no submitted order on the board offered a Split action");
		}

		await splitButtons.first().click();
		await page.waitForSelector(".rms-item-card", { timeout: 30000 });
		const splitDialog = await dialog(page, "Split Bill");

		// Move one unit of the first line onto the new bill.
		await splitDialog.locator(".rms-split-more").first().click();
		const shareText = await splitDialog
			.locator(".rms-split-totals > div")
			.first()
			.locator("b")
			.innerText();
		const remainsText = await splitDialog
			.locator(".rms-split-totals > div")
			.last()
			.locator("b")
			.innerText();
		const share = parseCurrency(shareText);
		const remains = parseCurrency(remainsText);
		if (share <= 0) fail("moving a line moved no money onto the new bill");
		// Both sides must carry money, or this is a bill handover rather than a split.
		if (remains <= 0) fail(`split left nothing on the original bill (share ${shareText})`);
		log(`split screen: this share ${shareText.trim()}, remains ${remainsText.trim()}`);
		await shot(page, "07c-split-bill");

		await splitDialog.locator(".btn-modal-primary", { hasText: "Split" }).click();
		const splitDone = await dialog(page, "Bill Split");

		const invoicesBeforeShare = await countInvoices(page);
		await splitDone.locator("button", { hasText: "Pay This Share Now" }).click();

		const sharePay = await dialog(page, "Payment");
		await sharePay.locator(".btn-modal-primary", { hasText: "Take Payment" }).click();
		await dialog(page, "Paid");

		const invoicesAfterShare = await countInvoices(page);
		if (invoicesAfterShare !== invoicesBeforeShare + 1) {
			fail(
				`paying a split share posted ${
					invoicesAfterShare - invoicesBeforeShare
				} invoices, expected exactly 1`
			);
		}
		log(
			`split share settled to its own invoice (${invoicesBeforeShare} -> ${invoicesAfterShare})`
		);
		await page.keyboard.press("Escape");
		await shot(page, "07d-split-paid");

		// ------------------------------------------------ add a round (FR-03) ---
		// Drinks first, mains later. The whole feature rests on firing being a delta, so
		// the assertion that matters is that the kitchen gets *one* new ticket — not a
		// second copy of everything the table already had.
		await gotoOutletPage(page, "/desk/rms-orders", ".rms-orders-board");
		await page.waitForTimeout(2500);

		const addButton = page.locator(".rms-order-add").first();
		if ((await addButton.count()) === 0) fail("no submitted order on the board offered Add");

		const addOrder = await addButton
			.locator("xpath=ancestor::*[contains(@class,'rms-order-card')]")
			.getAttribute("data-name");
		const ticketsBefore = await ticketCount(page, addOrder);
		const billBefore = await billTotal(page, addOrder);

		await addButton.click();
		await page.waitForSelector(".rms-item-card", { timeout: 30000 });
		await page.waitForSelector(".rms-adding-banner", { timeout: 20000 });
		if ((await page.locator(".rms-sent-lines").count()) === 0) {
			fail("add mode did not show what had already been sent to the kitchen");
		}
		log(`adding to ${addOrder}: ${ticketsBefore} ticket(s), bill ${billBefore}`);

		await page.locator(".rms-item-card").nth(1).click();
		await page.waitForSelector(".rms-cart-line", { timeout: 10000 });
		await shot(page, "07e-add-round");
		await page.locator(".rms-send-kitchen").click();
		await page.waitForTimeout(4000);

		const ticketsAfter = await ticketCount(page, addOrder);
		const billAfter = await billTotal(page, addOrder);
		if (ticketsAfter !== ticketsBefore + 1) {
			fail(
				`adding a round produced ${
					ticketsAfter - ticketsBefore
				} kitchen ticket(s), expected 1`
			);
		}
		if (billAfter <= billBefore) fail(`bill did not grow: ${billBefore} -> ${billAfter}`);
		log(
			`round fired: tickets ${ticketsBefore} -> ${ticketsAfter}, bill ${billBefore} -> ${billAfter}`
		);

		// -------------------------------------------------- realtime (NFR-02) ---
		// A KDS screen must pick up a new order over socket.io without reloading.
		const kds = await context.newPage();
		await gotoOutletPage(kds, "/desk/rms-kds", ".rms-kds-react");
		await kds.waitForTimeout(1500);
		const before = await kds.locator(".rms-ticket").count();

		await gotoOutletPage(page, "/desk/rms-pos", ".rms-item-card");
		await page.locator(".rms-order-type", { hasText: "Counter" }).click();
		await page.locator(".rms-item-card", { hasText: "Burger" }).first().click();

		const firedAt = Date.now();
		await page.locator(".rms-send-kitchen").click();

		let after = before;
		let elapsed = 0;
		// Poll the KDS page only — never reload it, or the socket push proves nothing.
		for (let i = 0; i < 100; i++) {
			await kds.waitForTimeout(250);
			after = await kds.locator(".rms-ticket").count();
			if (after > before) {
				elapsed = Date.now() - firedAt;
				break;
			}
		}

		if (after <= before) {
			await kds.screenshot({ path: `${SHOTS}/error-realtime.png` });
			fail(`KDS did not receive the order over socket.io (still ${after} tickets)`);
		}
		const realtime = await kds.evaluate((firedAt) => {
			const c = window.cur_page?.page?.rms_kds;
			const last = c?.last_realtime_at ? Number(c.last_realtime_at) : null;
			return {
				connected: Boolean(frappe.realtime?.socket?.connected),
				hasHandler: Boolean(c?.handler),
				lastRealtimeAt: last,
				eventWon: Boolean(last && last >= firedAt - 250),
			};
		}, firedAt);
		const live = realtime.connected && realtime.hasHandler && realtime.eventWon;
		const path = live ? "socket push" : "poll fallback";
		log(
			`KDS picked up the order via ${path}: ${before} → ${after} tickets in ${elapsed}ms, no reload`
		);
		const chip = await kds
			.locator(".rms-conn")
			.innerText()
			.catch(() => "(none)");
		log(`connection chip reads "${chip.trim()}"`);
		if (realtime.connected && realtime.hasHandler && !realtime.eventWon) {
			console.log("      WARNING: socket connected, but no KDS realtime event was recorded");
		}
		if (live && elapsed > 2000) {
			console.log(`      WARNING: NFR-02 targets under 2s, took ${elapsed}ms`);
		}
		await kds.screenshot({ path: `${SHOTS}/08-kds-realtime.png` });
		await kds.close();

		// -------------------------------------------------------------- offline ---
		// The one behaviour a Python test structurally cannot reach: kill the network
		// under a *loaded* page, take a sale, and prove it is not lost.
		await gotoOutletPage(page, "/desk/rms-pos", ".rms-item-card");
		await page.locator(".rms-order-type", { hasText: "Counter" }).click();
		await page.waitForTimeout(400);

		const invoicesBefore = await countInvoices(page);

		networkDown = true;
		await context.setOffline(true);
		await page.evaluate(() => window.dispatchEvent(new Event("offline")));
		await page.waitForTimeout(400);

		// Desk is a client-side app once loaded: the menu must still be usable.
		const offlineItems = await page.locator(".rms-item-card").count();
		if (offlineItems === 0) fail("menu vanished when the network dropped");
		await page.locator(".rms-item-card", { hasText: "Burger" }).first().click();
		await page.waitForSelector(".rms-cart-line", { timeout: 5000 });
		log(`offline: ${offlineItems} menu items still usable, cart accepts items`);

		await page.locator(".rms-pay").click();
		const offlineDialog = await dialog(page, "Payment");
		await offlineDialog.locator(".btn-modal-primary", { hasText: "Take Payment" }).click();

		const held = await dialog(page, "Saved Offline");
		await held.locator(".modal-header .btn-modal-close, button.close").first().click();
		await page.waitForTimeout(500);

		const queued = await page.evaluate(() =>
			JSON.parse(localStorage.getItem("rms_pos_outbox") || "[]")
		);
		if (queued.length !== 1) fail(`expected 1 order in the outbox, found ${queued.length}`);
		if (!queued[0].payload.payments?.length) fail("queued order carries no tender");
		log(`offline sale queued on the terminal (${queued.length} pending, tender attached)`);

		// ---- the guest has paid and must leave with paper (G4) ----
		// Both normal print paths are server calls, so neither can run here. The receipt is
		// rendered into an iframe from the outbox snapshot; assert on its text rather than
		// on the fact that print() was called, because headless Chromium silently no-ops
		// printing and that would make an empty receipt look like a pass.
		const slip = await page.evaluate(() => {
			const frame = document.querySelector("iframe.rms-provisional-receipt");
			return frame ? frame.contentDocument.body.innerText : null;
		});
		if (!slip) fail("no provisional receipt was produced for an offline sale");
		if (!/PROVISIONAL/i.test(slip)) fail("provisional receipt is not marked provisional");
		if (!/NOT A TAX INVOICE/i.test(slip))
			fail("provisional receipt does not disclaim tax status");
		if (!/Burger/i.test(slip)) fail("provisional receipt does not list what was sold");
		if (!/Ref/i.test(slip))
			fail("provisional receipt carries no reference to match the invoice");
		// The whole point of "provisional": it must not carry an invoice number, because
		// none exists until the order replays.
		if (/ACC-SINV-/i.test(slip))
			fail("provisional receipt claims an invoice number it cannot have");
		log("provisional receipt printed offline: marked PROVISIONAL, no invoice number");

		const chipText = await page.locator(".rms-net-chip").innerText();
		if (!/queued/i.test(chipText))
			fail(`status chip does not show the backlog: "${chipText}"`);
		log(`status chip reads "${chipText.trim()}"`);
		await shot(page, "09-offline-queued");

		// ---- reconnect: the backlog must drain without anyone pressing anything ----
		await context.setOffline(false);
		await page.evaluate(() => window.dispatchEvent(new Event("online")));

		let drained = false;
		for (let i = 0; i < 60; i++) {
			await page.waitForTimeout(500);
			const left = await page.evaluate(() =>
				JSON.parse(localStorage.getItem("rms_pos_outbox") || "[]")
			);
			if (!left.length) {
				drained = true;
				break;
			}
		}
		if (!drained) fail("outbox never drained after the network came back");

		// ---- and the invoice number the slip promised must now be offerable ----
		// The provisional slip tells the guest an invoice follows. This is where it does:
		// the replay returns the real order and invoice, and the cashier is offered the
		// full receipt rather than having to hunt the order down by hand.
		const syncedDialog = await dialog(page, "Offline Orders Synced");
		const syncedRows = await syncedDialog.locator(".rms-synced-receipts tbody tr").count();
		if (syncedRows !== 1)
			fail(`expected 1 synced order offered for reprint, found ${syncedRows}`);
		const syncedText = await syncedDialog.locator(".rms-synced-receipts tbody").innerText();
		if (!/ACC-SINV-|SINV-/i.test(syncedText))
			fail(`synced order was offered without an invoice number: "${syncedText.trim()}"`);
		log(`replayed order now carries an invoice: ${syncedText.trim().replace(/\s+/g, " ")}`);
		await syncedDialog.locator(".modal-header .btn-modal-close, button.close").first().click();
		await page.waitForTimeout(400);

		const invoicesAfter = await countInvoices(page);
		if (invoicesAfter !== invoicesBefore + 1) {
			fail(`expected 1 new invoice after sync, went ${invoicesBefore} -> ${invoicesAfter}`);
		}
		log(
			`reconnected: outbox drained automatically, invoices ${invoicesBefore} → ${invoicesAfter}`
		);
		await shot(page, "10-offline-synced");

		// -------------------------------------------------------------- printing ---
		// No RMS Printer is configured on the test outlet, so the server must report
		// "no_printer" and the client must fall back to the browser dialog rather than
		// leaving the cashier with no way to hand over paper.
		const printResult = await page.evaluate(async (name) => {
			const r = await frappe.call({
				method: "rms.api.printing.print_receipt",
				args: { order: name },
			});
			return r.message;
		}, lastOrderId);

		if (printResult.printed)
			fail("no printer is configured, yet the server claimed it printed");
		if (printResult.reason !== "no_printer") {
			fail(`expected reason "no_printer", got ${JSON.stringify(printResult)}`);
		}
		log(`thermal print declined cleanly (${printResult.reason}), browser fallback stands`);

		// ------------------------------------------------------------- QR order ---
		// A guest orders from their own phone: a separate browser context with no session
		// at all, which is the only way to prove the page really works unauthenticated.
		// A table with nothing on it, in preference to whichever sorts first. The steps above
		// leave a bill open on the table they used, and a QR order accepted onto an occupied
		// table merges — correct behaviour, but it skips the second-round steps below, which
		// are the ones proving the gate holds for the whole meal.
		const token = await page.evaluate(async (outlet) => {
			const r = await frappe.call({
				method: "frappe.client.get_list",
				args: {
					doctype: "RMS Dining Table",
					filters: { outlet, is_active: 1 },
					fields: ["name", "qr_token", "current_active_order"],
					limit: 20,
				},
			});
			const tables = r.message || [];
			return tables.find((t) => !t.current_active_order) || tables[0];
		}, OUTLET);

		if (!token || !token.qr_token) fail("no dining table carries a QR token");

		const guestContext = await browser.newContext({
			viewport: { width: 390, height: 844 },
			userAgent:
				"Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 " +
				"(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
		});
		const guest = await guestContext.newPage();

		try {
			await guest.goto(`${BASE}/table?t=${encodeURIComponent(token.qr_token)}`, {
				waitUntil: "domcontentloaded",
			});
			await guest.waitForSelector(".g-item", { timeout: 30000 });

			const whoami = await guest.evaluate(() => frappe.session.user);
			if (whoami !== "Guest") fail(`guest page ran as "${whoami}", expected Guest`);

			const menuCount = await guest.locator(".g-item").count();
			log(`guest phone: menu loaded as ${whoami}, ${menuCount} items`);

			await guest.locator("[data-inc]").first().click();
			await guest.locator("[data-inc]").first().click();
			await guest.waitForTimeout(300);

			// ---- the basket: the guest must be able to take something back out ----
			await guest.locator("#g-bar-view").click();
			await guest.waitForSelector(".g-line", { timeout: 10000 });
			if ((await guest.locator(".g-line").count()) !== 1)
				fail("two taps on one item produced more than one basket line");

			const qtyOf = async () =>
				(await guest.locator(".g-line [data-qty]").first().innerText()).trim();
			if ((await qtyOf()) !== "2") fail(`basket shows qty ${await qtyOf()}, expected 2`);

			await guest.locator('.g-line [data-act="dec"]').first().click();
			await guest.waitForTimeout(200);
			if ((await qtyOf()) !== "1") fail("the basket stepper did not decrement");

			// The note must survive a quantity change. The old page rebuilt the whole DOM on
			// every tap, so a guest typing an allergy lost it mid-order — the single defect
			// this rewrite exists to make impossible rather than merely unlikely.
			await guest.locator("#g-note").fill("no peanuts");
			await guest.locator('.g-line [data-act="inc"]').first().click();
			await guest.waitForTimeout(200);
			if ((await guest.locator("#g-note").inputValue()) !== "no peanuts")
				fail("the kitchen note was wiped by a quantity change");

			await guest.locator('.g-line [data-act="rm"]').first().click();
			await guest.waitForTimeout(200);
			if (await guest.locator(".g-line").count())
				fail("the remove control left the line in the basket");
			if (!(await guest.locator("#g-send").isDisabled()))
				fail("Send stayed enabled with an empty basket");
			log("basket: stepper, remove and the note all survive a repaint");

			await guest.locator('[data-act="close-sheet"]').first().click();
			await guest.locator("[data-inc]").first().click();
			await guest.locator("#g-bar-view").click();
			await guest.waitForSelector(".g-line", { timeout: 10000 });

			const sendBtn = guest.locator("#g-send");
			if (await sendBtn.isDisabled()) fail("Send stayed disabled with a full basket");
			await sendBtn.click();

			await guest.waitForSelector(".g-done", { timeout: 20000 });
			const doneText = await guest.locator(".g-done").innerText();
			const qrOrder = doneText.match(/RMS-ORD-[\w-]+/);
			if (!qrOrder) fail(`no order id in the guest confirmation: ${doneText}`);
			log(`guest order placed from the phone: ${qrOrder[0]}`);

			// It must be tagged QR and, by default, have reached NOBODY: staff approval is
			// the point. The kitchen check moved below, after a member of staff accepts it.
			const check = await page.evaluate(async (name) => {
				const doc = await frappe.call({
					method: "frappe.client.get_value",
					args: {
						doctype: "RMS Order",
						filters: { name },
						fieldname: ["order_source", "docstatus", "dining_table"],
					},
				});
				const tickets = await frappe.call({
					method: "frappe.client.get_count",
					args: { doctype: "RMS KDS Ticket", filters: { order: name } },
				});
				return { ...doc.message, tickets: tickets.message };
			}, qrOrder[0]);

			if (check.order_source !== "QR")
				fail(`order_source is ${check.order_source}, expected QR`);
			if (check.docstatus !== 0)
				fail("guest order was submitted without anyone approving it");
			if (check.tickets) fail("guest order fired the kitchen before it was approved");
			log(`order tagged ${check.order_source}, held as a draft, no kitchen ticket`);

			// A tampered price must not be honoured even when sent directly to the endpoint.
			const tampered = await guest.evaluate(
				async ([t, code]) => {
					try {
						const r = await frappe.call({
							method: "rms.api.guest.place_order",
							args: {
								token: t,
								items: JSON.stringify([{ item_code: code, qty: 1, rate: 1 }]),
							},
							type: "POST",
						});
						return {
							ok: true,
							order: r.message.order_id,
							total: r.message.grand_total,
						};
					} catch (e) {
						return { ok: false };
					}
				},
				[token.qr_token, "_RMS Test Burger"]
			);

			if (tampered.ok && tampered.total <= 1) {
				fail(`client-supplied rate was honoured: grand_total came back ${tampered.total}`);
			}
			log(`price tampering rejected by the server (total ${tampered.total}, not 1)`);
			await guest.screenshot({ path: `${SHOTS}/11-guest-order.png` });

			// ---- and now a member of staff lets it through ----
			// The gate is only worth anything if it opens. Driven through the board rather
			// than the API so the Accept button, its wiring and the endpoint are all proven
			// by the same step.
			await page.evaluate((outlet) => {
				frappe.route_options = { outlet };
				frappe.set_route("rms-orders");
			}, OUTLET);
			const card = page.locator(`.rms-order-card[data-name="${qrOrder[0]}"]`);
			await card.waitFor({ timeout: 30000 });

			const noteOnCard = await card.locator(".rms-order-note").count();
			if (!noteOnCard) fail("the guest note never reached the staff card");

			await card.locator(".rms-order-accept").click();
			await page.waitForTimeout(2500);

			const accepted = await page.evaluate(async (name) => {
				const doc = await frappe.call({
					method: "frappe.client.get_value",
					args: {
						doctype: "RMS Order",
						filters: { name },
						fieldname: ["docstatus", "status", "merged_into"],
					},
				});
				const tickets = await frappe.call({
					method: "frappe.client.get_count",
					args: { doctype: "RMS KDS Ticket", filters: { order: name } },
				});
				return { ...doc.message, tickets: tickets.message };
			}, qrOrder[0]);

			// Either it was submitted on its own, or it was merged onto the table's open
			// bill — both are correct outcomes, and which one depends on what else that
			// table is carrying by the time this step runs.
			const merged = !!accepted.merged_into;
			if (!merged && accepted.docstatus !== 1)
				fail(`accepting left the order at docstatus ${accepted.docstatus}`);
			if (!merged && !accepted.tickets)
				fail("accepting the order produced no kitchen ticket");
			log(
				merged
					? `accepted and merged onto ${accepted.merged_into} — one bill for the table`
					: `accepted: submitted with ${accepted.tickets} kitchen ticket(s)`
			);
			await shot(page, "12-guest-order-accepted");

			// ---- the guest orders a second round onto the bill now cooking ----
			// The gate has to hold for the whole meal, not just the first round: the phone
			// keeps its order id, so the round joins the same bill rather than opening a
			// second one, and it sits unfired until a human approves it too.
			if (!merged) {
				await guest.locator('[data-act="again"]').click();
				await guest.waitForSelector(".g-item", { timeout: 15000 });
				await guest.locator("[data-inc]").first().click();
				await guest.locator("#g-bar-view").click();
				await guest.waitForSelector(".g-line", { timeout: 10000 });
				await guest.locator("#g-send").click();
				await guest.waitForSelector(".g-done", { timeout: 20000 });

				const round = await page.evaluate(async (name) => {
					const doc = await frappe.call({
						method: "frappe.client.get_value",
						args: {
							doctype: "RMS Order",
							filters: { name },
							fieldname: ["total_qty"],
						},
					});
					const waiting = await frappe.call({
						method: "frappe.client.get_count",
						args: {
							doctype: "RMS Order Item",
							filters: { parent: name, awaiting_approval: 1, is_voided: 0 },
						},
					});
					const tickets = await frappe.call({
						method: "frappe.client.get_count",
						args: { doctype: "RMS KDS Ticket", filters: { order: name } },
					});
					return { ...doc.message, waiting: waiting.message, tickets: tickets.message };
				}, qrOrder[0]);

				if (!round.waiting)
					fail("the second round did not land on the bill as an unapproved line");
				log(
					`second round joined ${qrOrder[0]}: ${round.waiting} item(s) awaiting approval, ` +
						`still ${round.tickets} kitchen ticket(s)`
				);

				// And the gate opens: approving fires only the new line.
				//
				// This page is *already* on the board — it was left here by the accept
				// step — and `frappe.router.push_state` returns without routing when the
				// path and the query both match, so this `set_route` re-affirms the same
				// outlet and fires no `on_page_show`, hence no refresh. The card is
				// therefore on screen from the previous poll, showing the bill as it was
				// before the round: `waitFor` resolves instantly against a stale render.
				//
				// So wait for the badge rather than sample the DOM once. The board polls
				// every 15s (POLL_MS in rms_orders.js) and realtime is not proxied under
				// `bench serve` — see README — so the poll is the only thing that will
				// bring the round across, and it can be a full interval away.
				await page.evaluate((outlet) => {
					frappe.route_options = { outlet };
					frappe.set_route("rms-orders");
				}, OUTLET);
				const live = page.locator(`.rms-order-card[data-name="${qrOrder[0]}"]`);
				await live.waitFor({ timeout: 30000 });
				try {
					await live.locator(".rms-order-pending").waitFor({ timeout: 30000 });
				} catch (e) {
					fail("the board did not flag the bill as carrying items to approve");
				}

				await live.locator(".rms-order-accept").click();
				await page.waitForTimeout(2500);

				const approved = await page.evaluate(async (name) => {
					const waiting = await frappe.call({
						method: "frappe.client.get_count",
						args: {
							doctype: "RMS Order Item",
							filters: { parent: name, awaiting_approval: 1, is_voided: 0 },
						},
					});
					const tickets = await frappe.call({
						method: "frappe.client.get_count",
						args: { doctype: "RMS KDS Ticket", filters: { order: name } },
					});
					return { waiting: waiting.message, tickets: tickets.message };
				}, qrOrder[0]);

				if (approved.waiting) fail("approving left items still awaiting approval");
				if (approved.tickets <= round.tickets)
					fail("approving the round produced no new kitchen ticket");
				log(
					`round approved: tickets ${round.tickets} → ${approved.tickets}, one bill throughout`
				);
				await shot(page, "13-guest-round-approved");
			}
		} finally {
			await guestContext.close();
		}

		// -------------------------------------------------------------- QR cards ---
		// Stage 17 is undeployable without a printable code: verify a manager can actually
		// produce table cards, and that each card carries a scannable vector symbol.
		const qrResult = await page.evaluate(async (outlet) => {
			try {
				const r = await frappe.call({
					method: "rms.api.printing.table_qr_sheet",
					args: { outlet },
				});
				return { ok: true, html: r.message };
			} catch (e) {
				// Playwright serialises a bare rejection as "Object", which says nothing.
				return {
					ok: false,
					exc: String(e?.exc || e?.message || JSON.stringify(e)).slice(0, 400),
				};
			}
		}, OUTLET);
		if (!qrResult.ok) fail(`QR sheet call rejected: ${qrResult.exc}`);
		const qrSheet = qrResult.html;

		const cardCount = (qrSheet.match(/class="card"/g) || []).length;
		const svgCount = (qrSheet.match(/<svg/g) || []).length;
		if (!cardCount) fail("QR sheet rendered no cards");
		if (svgCount !== cardCount) fail(`${cardCount} cards but ${svgCount} QR symbols`);
		if (!/viewBox/.test(qrSheet)) fail("QR symbols are not scalable vectors");
		log(`QR sheet built: ${cardCount} printable card(s), ${svgCount} vector symbol(s)`);

		// The URL lives inside the QR path data, not as text, so rather than decode the
		// symbol: assert the sheet contains byte-for-byte the code generated for this
		// table's token, then check that token's URL really opens the menu. Together those
		// two links prove the printed card leads somewhere that works.
		const printedCard = await page.evaluate(async (outlet) => {
			const t = await frappe.call({
				method: "frappe.client.get_list",
				args: {
					doctype: "RMS Dining Table",
					filters: { outlet, is_active: 1 },
					fields: ["name", "qr_token"],
					limit: 1,
				},
			});
			const row = t.message[0];
			const svg = await frappe.call({
				method: "rms.api.printing.table_qr",
				args: { table: row.name },
			});
			return { token: row.qr_token, svg: svg.message };
		}, OUTLET);

		if (!qrSheet.includes(printedCard.svg)) {
			fail("the sheet's QR symbol is not the one generated for that table's token");
		}
		log("printed symbol matches the code generated for that table's token");

		const scanned = await browser.newContext();
		const scanPage = await scanned.newPage();
		try {
			await scanPage.goto(`${BASE}/table?t=${encodeURIComponent(printedCard.token)}`, {
				waitUntil: "domcontentloaded",
			});
			await scanPage.waitForSelector(".g-item", { timeout: 30000 });
			const n = await scanPage.locator(".g-item").count();
			log(`the URL behind that card opens the guest menu (${n} items)`);
		} finally {
			await scanned.close();
		}

		// ------------------------------------------------------------------ done ---
		const ENVIRONMENTAL = /favicon|sourcemap|Failed to load resource.*404|socket\.io/i;
		//: Only forgiven while the network was deliberately down.
		const DISCONNECTED =
			/ERR_INTERNET_DISCONNECTED|ERR_NETWORK|Failed to fetch|pageerror: Object/i;

		const realErrors = errors.filter(
			(e) => !ENVIRONMENTAL.test(e.text) && !(e.offline && DISCONNECTED.test(e.text))
		);
		if (realErrors.length) {
			console.log(`\n  JS console errors (${realErrors.length}):`);
			realErrors.slice(0, 8).forEach((e) => console.log(`    - ${e.text.slice(0, 160)}`));
			fail(`${realErrors.length} JS console errors`);
		}
		const forgiven = errors.filter((e) => e.offline && DISCONNECTED.test(e.text)).length;
		log(`no JS console errors (${forgiven} connectivity error(s) ignored while offline)`);

		console.log("\n  PASS — full POS → KDS → floor round trip in a real browser\n");
	} finally {
		await shot(page, "99-final").catch(() => {});
		await browser.close();
	}
}

run().catch((e) => {
	console.error(e.message);
	process.exit(1);
});
