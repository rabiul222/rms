import { chromium } from "playwright";
const BASE = "http://localhost:8005";
const b = await chromium.launch({ headless: true, channel: "chrome" });
const p = await b.newPage();
const bad = [];
p.on("response", (r) => {
	if (r.status() >= 400) bad.push(`${r.status()} ${r.request().method()} ${r.url()}`);
});
await p.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
await p.fill("#login_email", "Administrator");
await p.fill("#login_password", "admin");
await p.click(".btn-login, button[type=submit]");
await p.waitForURL(/\/(app|desk)/, { timeout: 40000 });
for (const route of ["rms-floor", "rms-pos", "rms-kds", "rms-orders"]) {
	bad.length = 0;
	await p.goto(`${BASE}/app/${route}`, { waitUntil: "domcontentloaded" });
	await p.waitForTimeout(6000);
	console.log(`\n${route}: ${bad.length} failed request(s)`);
	[...new Set(bad)].forEach((x) => console.log("   " + x.slice(0, 160)));
}
await b.close();
