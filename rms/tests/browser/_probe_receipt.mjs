/** Render the offline provisional receipt at 80mm and shoot it, to check it reads as paper. */
import { chromium } from "playwright";

const BASE = process.env.RMS_BASE || "http://localhost:8005";
const OUTLET = process.env.RMS_OUTLET || "Shadhona Dhanmondi";

const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await browser.newPage({ viewport: { width: 420, height: 900 } });

await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
await page.fill("#login_email", "Administrator");
await page.fill("#login_password", "admin");
await page.click("button.btn-login, .btn-login, button[type=submit]");
await page.waitForURL(/\/(app|desk)/, { timeout: 30000 });

await page.goto(`${BASE}/desk/rms-pos`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".rms-pos-shell", { timeout: 90000 });
await page.locator('select[data-fieldname="outlet"]').selectOption(OUTLET);
await page.waitForSelector(".rms-item-card", { timeout: 30000 });
await page.waitForTimeout(1500);

// Drive the controller directly: build a cart, snapshot it, render the slip. Cheaper than
// taking the whole page offline, and this probe is about the layout, not the plumbing.
const html = await page.evaluate(() => {
	const pos =
		document.querySelector(".rms-pos-shell").closest(".page-container")?.rms_pos ||
		window.cur_page?.page?.rms_pos ||
		Object.values(window.frappe.pages)
			.map((p) => p.rms_pos)
			.find(Boolean);

	pos.add_to_cart(pos.data.items[0].item_code);
	pos.add_to_cart(pos.data.items[0].item_code);
	pos.add_to_cart(pos.data.items[3].item_code);
	pos.order_type = "Counter";

	const payable = pos.cart_total() * 1.1;
	const receipt = pos.receipt_snapshot({
		payments: [{ mode_of_payment: "Cash", amount: Math.ceil(payable / 100) * 100 }],
		redeem: 0,
		payable,
	});
	return pos.provisional_receipt_html({
		payload: { idempotency_key: "demo-ref-8f3a91c2" },
		receipt,
	});
});

const shot = await browser.newPage({ viewport: { width: 340, height: 900 } });
await shot.setContent(html);
await shot.waitForTimeout(300);
await shot.screenshot({ path: "shots/offline-receipt.png", fullPage: true });
console.log("wrote shots/offline-receipt.png");

await browser.close();
