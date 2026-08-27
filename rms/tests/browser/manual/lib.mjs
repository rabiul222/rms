/**
 * Capture harness for the user manual's videos.
 *
 * Every clip in `rms/public/manual/videos/` is produced by driving the real app in a real
 * browser, so the manual cannot document a screen that no longer exists: if a control is
 * renamed the recorder fails rather than shipping a stale video.
 *
 * Three things here exist because a screen recording is not a test run:
 *
 * - **The cursor is synthetic.** Playwright's mouse is real input, and real input is not
 *   composited into the recorded frames — a video of a click looks like the page changing
 *   on its own. So a DOM cursor is injected and driven alongside the real mouse, with a
 *   ripple on click. Both move together; the real one does the work, the fake one is what
 *   you see.
 * - **The caption is in the page, not burned in afterwards.** Anything outside the page is
 *   outside the recording, and post-processing every clip would need ffmpeg, which is not
 *   a dependency this repo has. A fixed-position overlay records for free.
 * - **Pacing is deliberate.** `slowMo` paces input but not the app's own transitions, so
 *   steps hold explicitly. A clip that races is worse than no clip.
 */
import { chromium } from "playwright";
import { mkdirSync, renameSync, rmSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";

export const BASE = process.env.RMS_BASE || "http://localhost:8005";
export const USER = process.env.RMS_USER || "Administrator";
export const PASS = process.env.RMS_PASS || "admin";
export const OUTLET = process.env.RMS_OUTLET || "_RMS Test Bistro";

/** Where finished clips land. Served by Frappe at /assets/rms/manual/videos/. */
export const VIDEO_DIR =
	process.env.RMS_MANUAL_VIDEOS ||
	join(dirname(new URL(import.meta.url).pathname), "../../../public/manual/videos");

const RAW_DIR = join(dirname(new URL(import.meta.url).pathname), ".raw");
const SIZE = { width: 1440, height: 900 };

/** Injected before any app script so it survives every navigation within a clip. */
const OVERLAY = () => {
	if (window.__rmsOverlayInstalled) return;
	window.__rmsOverlayInstalled = true;

	const install = () => {
		if (!document.body || document.getElementById("rms-manual-overlay")) return;

		const style = document.createElement("style");
		style.textContent = `
			/* A pill, not a full-width bar. The POS puts Send to Kitchen and Pay in the
			   bottom-right corner, and a gradient strip across the foot of the screen hid
			   exactly the two controls most of these clips exist to show. */
			#rms-manual-overlay {
				position: fixed; left: 22px; bottom: 20px; z-index: 2147483647;
				max-width: 58vw;
				font: 600 16px/1.4 -apple-system, "Segoe UI", Roboto, sans-serif;
				color: #fff; background: rgba(6,10,20,.93);
				border-radius: 12px; box-shadow: 0 8px 28px rgba(0,0,0,.34);
				padding: 12px 18px 12px 12px; pointer-events: none;
				display: flex; align-items: center; gap: 12px;
				opacity: 0; transform: translateY(6px);
				transition: opacity .25s ease, transform .25s ease;
			}
			#rms-manual-overlay.on { opacity: 1; transform: none; }
			/* Flipped to the top when a step drives something in the lower-left. */
			#rms-manual-overlay.top { bottom: auto; top: 76px; }
			#rms-manual-overlay .step {
				flex: none; background: #10b981; color: #04231a;
				border-radius: 999px; padding: 3px 12px; font-size: 14px; font-weight: 700;
				letter-spacing: .02em;
			}
			#rms-manual-cursor {
				position: fixed; z-index: 2147483646; width: 26px; height: 26px;
				margin: -3px 0 0 -3px; pointer-events: none; opacity: 0;
				transition: opacity .2s ease;
			}
			#rms-manual-cursor.on { opacity: 1; }
			#rms-manual-cursor svg { display: block; filter: drop-shadow(0 2px 4px rgba(0,0,0,.5)); }
			#rms-manual-ripple {
				position: fixed; z-index: 2147483645; width: 14px; height: 14px;
				margin: -7px 0 0 -7px; border-radius: 50%; pointer-events: none;
				background: rgba(16,185,129,.55); border: 2px solid #10b981;
				opacity: 0; transform: scale(1);
			}
			@keyframes rms-manual-ping {
				0%   { opacity: .95; transform: scale(.4); }
				100% { opacity: 0;   transform: scale(3.6); }
			}
			#rms-manual-ripple.ping { animation: rms-manual-ping .55s ease-out; }
		`;
		document.head.appendChild(style);

		const bar = document.createElement("div");
		bar.id = "rms-manual-overlay";
		bar.innerHTML = `<span class="step"></span><span class="text"></span>`;
		document.body.appendChild(bar);

		const cur = document.createElement("div");
		cur.id = "rms-manual-cursor";
		//: A drawn arrow rather than an emoji — emoji render differently per platform and
		//  the clips are captured on one machine but watched on many.
		cur.innerHTML = `<svg viewBox="0 0 24 24" width="26" height="26">
			<path d="M5 2.5 L5 19 L9.2 15.1 L11.9 21.2 L14.9 19.9 L12.2 13.9 L18 13.6 Z"
				fill="#fff" stroke="#111" stroke-width="1.3" stroke-linejoin="round"/></svg>`;
		document.body.appendChild(cur);

		const rip = document.createElement("div");
		rip.id = "rms-manual-ripple";
		document.body.appendChild(rip);

		//: The badge carries the step number alone, never "n of total". A clip's filmed
		//  steps and its written steps are close but not identical — a written step can
		//  need two moves on screen — so a total shown up front would sometimes be a lie.
		window.__rmsCaption = (text, step) => {
			bar.querySelector(".text").textContent = text || "";
			const s = bar.querySelector(".step");
			s.textContent = step ? String(step) : "";
			s.style.display = step ? "" : "none";
			bar.classList.toggle("on", !!text);
		};
		window.__rmsCaptionSide = (side) => bar.classList.toggle("top", side === "top");
		//: The caption's own rect, so the driver can move it off whatever it is about to click.
		window.__rmsCaptionRect = () => {
			const r = bar.getBoundingClientRect();
			return { x: r.x, y: r.y, w: r.width, h: r.height, top: bar.classList.contains("top") };
		};
		window.__rmsCursor = (x, y) => {
			cur.style.left = `${x}px`;
			cur.style.top = `${y}px`;
			cur.classList.add("on");
		};
		window.__rmsCursorHide = () => cur.classList.remove("on");
		window.__rmsRipple = (x, y) => {
			rip.style.left = `${x}px`;
			rip.style.top = `${y}px`;
			rip.classList.remove("ping");
			void rip.offsetWidth;
			rip.classList.add("ping");
		};
	};

	if (document.body) install();
	else document.addEventListener("DOMContentLoaded", install);
	//: Frappe swaps the whole desk container on route changes and can drop the nodes.
	setInterval(install, 400);
};

/** Long enough to read the caption without the clip dragging. */
const readingTime = (text) => Math.max(1400, Math.min(5200, 700 + String(text).length * 52));

/** A recorder bound to one clip. Created per action so each gets its own video file. */
export class Clip {
	constructor(browser, id, opts = {}) {
		this.browser = browser;
		this.id = id;
		this.total = opts.total || 0;
		this.n = 0;
	}

	static async open(browser, id, opts = {}) {
		const clip = new Clip(browser, id, opts);
		mkdirSync(RAW_DIR, { recursive: true });
		clip.context = await browser.newContext({
			viewport: SIZE,
			recordVideo: { dir: RAW_DIR, size: SIZE },
			storageState: opts.storageState,
			deviceScaleFactor: 1,
		});
		await clip.context.addInitScript(OVERLAY);
		//: A print dialog blocks headed Chrome forever; the manual documents printing by
		//  showing the button and the toast, never by opening the OS dialog.
		await clip.context.addInitScript(() => {
			window.print = () => {};
		});
		clip.page = await clip.context.newPage();
		clip.page.setDefaultTimeout(30000);
		return clip;
	}

	/** Show a numbered caption and hold it long enough to read. ~19 chars/sec, floor 1.4s. */
	async say(text, { hold } = {}) {
		this.n += 1;
		await this._caption(text, this.n);
		await this.page.waitForTimeout(hold ?? readingTime(text));
	}

	/** Caption without advancing the step number — for narrating a result. */
	async note(text, { hold } = {}) {
		await this._caption(text, this.n);
		await this.page.waitForTimeout(hold ?? readingTime(text));
	}

	async _caption(text, n) {
		await this.page
			.evaluate(([t, i]) => window.__rmsCaption && window.__rmsCaption(t, i), [text, n])
			.catch(() => {});
	}

	async pause(ms = 900) {
		await this.page.waitForTimeout(ms);
	}

	/** Glide the visible cursor to a point, real mouse in step with it. */
	async moveTo(x, y, steps = 22) {
		const from = this._pos || { x: SIZE.width / 2, y: SIZE.height - 120 };
		for (let i = 1; i <= steps; i++) {
			//: ease-out, so the pointer decelerates onto the target like a hand does
			const t = 1 - Math.pow(1 - i / steps, 3);
			const px = from.x + (x - from.x) * t;
			const py = from.y + (y - from.y) * t;
			await this.page
				.evaluate(([a, b]) => window.__rmsCursor && window.__rmsCursor(a, b), [px, py])
				.catch(() => {});
			await this.page.mouse.move(px, py);
			await this.page.waitForTimeout(11);
		}
		this._pos = { x, y };
	}

	/** Put the caption where it will not sit on top of what the next step touches. */
	async _avoid(box) {
		const rect = await this.page.evaluate(() => window.__rmsCaptionRect?.()).catch(() => null);
		if (!rect) return;
		const hits =
			box.x < rect.x + rect.w + 12 &&
			box.x + box.width > rect.x - 12 &&
			box.y < rect.y + rect.h + 12 &&
			box.y + box.height > rect.y - 12;
		if (!hits) return;
		await this.page
			.evaluate((s) => window.__rmsCaptionSide?.(s), rect.top ? "bottom" : "top")
			.catch(() => {});
		await this.page.waitForTimeout(320);
	}

	/** Resolve a target to the first *visible* match.
	 *
	 *  Frappe keeps a lot of markup in the DOM but hidden — dropdown items, inactive
	 *  dialogs, the collapsed sidebar. A plain `.first()` happily selects one of those and
	 *  then waits thirty seconds for it to appear, which is how two floor clips failed on
	 *  controls that were plainly on screen. */
	async _visible(target) {
		const base = typeof target === "string" ? this.page.locator(target) : target;
		try {
			await base.first().waitFor({ state: "visible", timeout: 2500 });
			return base.first();
		} catch {
			return base.filter({ visible: true }).first();
		}
	}

	/** Resolve a locator to its centre, scrolling it into view first. */
	async _centre(target) {
		const loc = await this._visible(target);
		await loc.waitFor({ state: "visible", timeout: 30000 });
		await loc.scrollIntoViewIfNeeded().catch(() => {});
		await this.page.waitForTimeout(220);
		const box = await loc.boundingBox();
		if (!box) throw new Error(`[${this.id}] no box for ${target}`);
		await this._avoid(box);
		return { loc, x: box.x + box.width / 2, y: box.y + box.height / 2 };
	}

	/** Pin the caption to the top or bottom for the rest of the clip. */
	async caption(side) {
		await this.page.evaluate((s) => window.__rmsCaptionSide?.(s), side).catch(() => {});
	}

	/** Point at something without clicking — used to call out a region. */
	async point(target, { hold = 900 } = {}) {
		const { x, y } = await this._centre(target);
		await this.moveTo(x, y);
		await this.page.waitForTimeout(hold);
	}

	async click(target, { settle = 700 } = {}) {
		const { loc, x, y } = await this._centre(target);
		await this.moveTo(x, y);
		await this.page.waitForTimeout(180);
		await this.page.evaluate(
			([a, b]) => window.__rmsRipple && window.__rmsRipple(a, b),
			[x, y],
		);
		await this.page.waitForTimeout(120);
		await loc.click({ timeout: 30000 });
		await this.page.waitForTimeout(settle);
	}

	/** Type into a field at human speed, with the cursor shown landing on it. */
	async type(target, text, { clear = true, delay = 55 } = {}) {
		const { loc, x, y } = await this._centre(target);
		await this.moveTo(x, y);
		await this.page.evaluate(
			([a, b]) => window.__rmsRipple && window.__rmsRipple(a, b),
			[x, y],
		);
		await loc.click();
		if (clear) await loc.fill("");
		await loc.type(String(text), { delay });
		await this.page.waitForTimeout(400);
	}

	/** Finish the clip and file the video under its action id. */
	async close() {
		await this.page
			.evaluate(() => {
				window.__rmsCaption && window.__rmsCaption("");
				window.__rmsCursorHide && window.__rmsCursorHide();
			})
			.catch(() => {});
		await this.page.waitForTimeout(500);
		const video = this.page.video();
		const raw = video ? await video.path() : null;
		await this.context.close();
		if (!raw) return null;
		mkdirSync(VIDEO_DIR, { recursive: true });
		const dest = join(VIDEO_DIR, `${this.id}.webm`);
		if (existsSync(dest)) rmSync(dest);
		renameSync(raw, dest);
		return dest;
	}

	/** Abandon a clip without filing its video — a failed take is not a manual page. */
	async discard() {
		const video = this.page.video();
		await this.context.close();
		try {
			const raw = video ? await video.path() : null;
			if (raw && existsSync(raw)) rmSync(raw);
		} catch {
			/* the file may never have been flushed */
		}
	}
}

export async function launch() {
	return chromium.launch({
		headless: process.env.RMS_HEADED !== "1",
		channel: process.env.RMS_CHANNEL || "chrome",
		args: ["--force-device-scale-factor=1", "--hide-scrollbars"],
	});
}

/** Log in once and reuse the session for every clip, so no clip wastes its first
 *  seconds on a login form that is documented exactly once. */
export async function signIn(browser) {
	const ctx = await browser.newContext({ viewport: SIZE });
	const page = await ctx.newPage();
	await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
	await page.fill("#login_email", USER);
	await page.fill("#login_password", PASS);
	await page.click("button.btn-login, .btn-login, button[type=submit]");
	await page.waitForURL(/\/(app|desk)/, { timeout: 30000 });
	const state = await ctx.storageState();
	await ctx.close();
	return state;
}

/** Navigate a clip to a Desk route and settle it on the manual's outlet.
 *
 *  The outlet picker is drawn only when the site has more than one outlet (see
 *  `selectOutlet` in pos_flow.mjs) — both shapes are correct, so this adapts. */
export async function gotoDesk(clip, route, ready) {
	await clip.page.goto(`${BASE}/desk/${route}`, { waitUntil: "domcontentloaded" });
	if (ready) await clip.page.waitForSelector(ready, { timeout: 45000 });
	await selectOutlet(clip.page);
	await clip.page.waitForTimeout(700);
}

export async function selectOutlet(page, outlet = OUTLET) {
	const select = page.locator("select.rms-outlet-select, .page-form select").first();
	if (await select.count().catch(() => 0)) {
		const opts = await select
			.locator("option")
			.allTextContents()
			.catch(() => []);
		if (opts.some((o) => o.trim() === outlet)) {
			await select.selectOption({ label: outlet }).catch(() => {});
			await page.waitForTimeout(900);
		}
	}
}
