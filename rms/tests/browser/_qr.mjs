import { chromium } from "playwright";
const BASE = "http://localhost:8005";
const b = await chromium.launch({ channel: "chrome", headless: true });
const p = await (await b.newContext()).newPage();
p.on("response", async (r) => {
	if (r.url().includes("api/method") && r.request().postData()?.includes("table_qr_sheet")) {
		console.log("HTTP", r.status());
		console.log("BODY", (await r.text().catch(() => "")).slice(0, 600));
	}
});
await p.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
await p.fill("#login_email", "Administrator");
await p.fill("#login_password", "admin");
await p.click("button.btn-login, .btn-login, button[type=submit]");
await p.waitForURL(/\/(app|desk)/, { timeout: 30000 });
await p.goto(`${BASE}/desk/rms-floor`, { waitUntil: "domcontentloaded" });
await p.waitForTimeout(3000);
const out = await p.evaluate(async () => {
	try {
		const r = await frappe.call({
			method: "rms.api.printing.table_qr_sheet",
			args: { outlet: "_RMS Test Bistro" },
		});
		return { ok: true, len: (r.message || "").length };
	} catch (e) {
		return {
			ok: false,
			keys: Object.keys(e || {}),
			exc: e?.exc?.slice?.(0, 400),
			msg: e?.message,
			status: e?.status,
		};
	}
});
console.log("RESULT", JSON.stringify(out, null, 1).slice(0, 900));
await b.close();
