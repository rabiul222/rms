/**
 * Generates the manual from the catalogue.
 *
 *   node manual/build.mjs
 *
 * Two outputs, one source:
 *   docs/USER_MANUAL.md   — the written manual, reviewable in a pull request
 *   rms/www/manual.html   — the browsable version, served by Frappe at /manual
 *
 * The HTML is deliberately self-contained: no CDN font, no external stylesheet, no script
 * from anywhere but itself. A POS on a restaurant LAN has to keep working when the uplink
 * drops, and a manual that only renders with an internet connection is useless in exactly
 * the situation where someone is reaching for it.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { SECTIONS } from "./catalogue.mjs";

const here = dirname(new URL(import.meta.url).pathname);
const APP = join(here, "../../..");
const REPO = join(APP, "..");
const VIDEO_DIR = join(APP, "public/manual/videos");
const VIDEO_URL = "/assets/rms/manual/videos";

const manifest = existsSync(join(here, "manifest.json"))
	? JSON.parse(readFileSync(join(here, "manifest.json"), "utf8"))
	: { results: [] };
const recorded = new Map(manifest.results.map((r) => [r.id, r]));

const hasVideo = (id) => existsSync(join(VIDEO_DIR, `${id}.webm`));

// ------------------------------------------------------------------- markdown ---

const esc = (s) => String(s);

function markdown() {
	const out = [];
	out.push("# RMS user manual\n");
	out.push(
		"Every action in the Restaurant Management System, with a recorded walkthrough of each.\n",
	);
	out.push(
		"> **This file is generated.** Edit the catalogue in " +
			"[rms/tests/browser/manual/sections/](../rms/tests/browser/manual/sections/) and run " +
			"`node manual/build.mjs`. The videos beside it are recorded by driving the real app — " +
			"see [Keeping this manual true](#keeping-this-manual-true).\n",
	);

	out.push("\n## Contents\n");
	for (const s of SECTIONS) {
		out.push(
			`- **${s.title}** — ${s.actions.map((a) => `[${a.title}](#${slug(a.title)})`).join(" · ")}`,
		);
	}
	out.push("");

	for (const s of SECTIONS) {
		out.push(`\n---\n\n## ${s.title}\n`);
		out.push(`${s.blurb}\n`);
		for (const a of s.actions) {
			out.push(`\n### ${a.title}\n`);
			out.push(`*${a.roles.join(", ")}* — ${a.summary}\n`);
			if (hasVideo(a.id)) {
				//: No duration is claimed. The recorder only knows how long the *take* ran,
				//  setup included, which is not how long the clip plays for — and a wrong
				//  number beside a link is worse than no number.
				out.push(
					`📹 **[Watch the recording](../rms/public/manual/videos/${a.id}.webm)** — ` +
						`or open \`/manual\` on the restaurant's own address to play it inline.\n`,
				);
			}
			a.steps.forEach((st, i) => out.push(`${i + 1}. ${esc(st)}`));
			out.push("");
			if (a.notes && a.notes.length) {
				a.notes.forEach((n) => out.push(`> ${esc(n)}\n`));
			}
		}
	}

	out.push("\n---\n");
	out.push("## Keeping this manual true\n");
	out.push(TRUTH_MD);
	return out.join("\n");
}

const slug = (s) =>
	String(s)
		.toLowerCase()
		.replace(/[^a-z0-9\s-]/g, "")
		.trim()
		.replace(/\s+/g, "-");

const TRUTH_MD = `
The videos are not screen-captured by hand. \`rms/tests/browser/manual/\` drives the real
application in a real browser and records each action, so a control that gets renamed
breaks the recording rather than quietly leaving a stale video in place.

\`\`\`bash
cd rms/tests/browser
npm install
node manual/record.mjs            # re-record every clip
node manual/record.mjs pay        # one section
node manual/record.mjs pay-cash   # one action
RMS_HEADED=1 node manual/record.mjs pay-cash   # watch it being filmed
node manual/build.mjs             # regenerate this file and /manual
\`\`\`

The site must be up and seeded — \`rms.tests.seed_demo.seed\` for the test outlet, or
\`rms.setup.demo_data.seed\` for the photographed menu these clips were filmed against.

**Recording is destructive.** Clips settle open bills, close and reopen shifts, fire
kitchen tickets and move tables. Point it at a demo site, never at a live one.
`;

// ----------------------------------------------------------------------- html ---

const h = (s) =>
	String(s)
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");

/** A deliberately small subset of markdown — bold, code and nothing else. The catalogue
 *  only uses those two, and a full parser is a dependency this repo does not need. */
const inline = (s) =>
	h(s)
		.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
		.replace(/`(.+?)`/g, "<code>$1</code>")
		.replace(/\*(.+?)\*/g, "<em>$1</em>");

function html() {
	const nav = SECTIONS.map(
		(s) => `
			<div class="nav-group">
				<div class="nav-title">${h(s.title)}</div>
				${s.actions.map((a) => `<a class="nav-link" href="#${a.id}" data-id="${a.id}">${h(a.title)}</a>`).join("\n")}
			</div>`,
	).join("\n");

	const body = SECTIONS.map(
		(s) => `
		<section class="chapter" id="sec-${s.id}">
			<h2>${h(s.title)}</h2>
			<p class="blurb">${inline(s.blurb)}</p>
			${s.actions.map(action).join("\n")}
		</section>`,
	).join("\n");

	return PAGE.replace("{{NAV}}", nav)
		.replace("{{BODY}}", body)
		.replace("{{COUNT}}", String(SECTIONS.reduce((n, s) => n + s.actions.length, 0)))
		.replace(
			"{{VIDEOS}}",
			String(SECTIONS.flatMap((s) => s.actions).filter((a) => hasVideo(a.id)).length),
		)
		.replace("{{BUILT}}", new Date().toISOString().slice(0, 10));
}

function action(a) {
	//: `#t=0.1` is a media fragment: it makes the browser seek to the first tenth of a
	//  second and paint that frame, so the player shows the screen rather than a black
	//  rectangle. `preload="metadata"` fetches only the header, not the whole clip — with
	//  `none` there is nothing to paint, and with `auto` the page pulls 107 MB on open.
	const video = hasVideo(a.id)
		? `<div class="video">
				<video preload="metadata" controls playsinline
					src="${VIDEO_URL}/${a.id}.webm#t=0.1"></video>
			</div>`
		: `<div class="video missing">No recording for this action yet — run <code>node manual/record.mjs ${h(a.id)}</code>.</div>`;

	return `
		<article class="action" id="${a.id}" data-search="${h((a.title + " " + a.summary + " " + a.steps.join(" ")).toLowerCase())}">
			<header>
				<h3>${h(a.title)}</h3>
				<div class="roles">${a.roles.map((r) => `<span class="role">${h(r)}</span>`).join("")}</div>
			</header>
			<p class="summary">${inline(a.summary)}</p>
			${video}
			<ol class="steps">${a.steps.map((s) => `<li>${inline(s)}</li>`).join("")}</ol>
			${(a.notes || []).map((n) => `<aside class="note">${inline(n)}</aside>`).join("")}
		</article>`;
}

const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>RMS — User manual</title>
<style>
	/* Self-contained by design: no webfont, no CDN. This page has to render on a
	   restaurant LAN with the uplink down, which is exactly when it gets opened. */
	:root {
		--bg: #ffffff; --fg: #16202c; --muted: #5b6b7c; --line: #e3e8ee;
		--accent: #0f9d76; --accent-soft: #e8f7f1; --card: #f7f9fb; --note: #fff8e6;
		--note-line: #e8c766; --code: #eef2f6;
	}
	@media (prefers-color-scheme: dark) {
		:root {
			--bg: #0e1319; --fg: #e6edf3; --muted: #9aabbb; --line: #24303c;
			--accent: #32c79b; --accent-soft: #102a22; --card: #151d26; --note: #241f10;
			--note-line: #6b5a22; --code: #1a2430;
		}
	}
	* { box-sizing: border-box; }
	body {
		margin: 0; background: var(--bg); color: var(--fg);
		font: 16px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
	}
	a { color: var(--accent); }
	.wrap { display: grid; grid-template-columns: 288px minmax(0, 1fr); gap: 0; }
	/* --- sidebar --- */
	.side {
		position: sticky; top: 0; height: 100vh; overflow-y: auto;
		border-right: 1px solid var(--line); padding: 22px 18px 60px; background: var(--card);
	}
	.brand { font-size: 19px; font-weight: 700; letter-spacing: -.01em; margin: 0 0 2px; }
	.tagline { color: var(--muted); font-size: 13px; margin: 0 0 16px; }
	#q {
		width: 100%; padding: 9px 11px; border: 1px solid var(--line); border-radius: 9px;
		background: var(--bg); color: var(--fg); font-size: 14px; margin-bottom: 16px;
	}
	#q:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
	.nav-group { margin-bottom: 14px; }
	.nav-title {
		font-size: 11px; text-transform: uppercase; letter-spacing: .08em;
		color: var(--muted); font-weight: 700; margin: 0 0 5px;
	}
	.nav-link {
		display: block; padding: 4px 9px; border-radius: 7px; text-decoration: none;
		color: var(--fg); font-size: 14px;
	}
	.nav-link:hover { background: var(--accent-soft); }
	.nav-link.active { background: var(--accent); color: #fff; }
	/* --- content --- */
	main { padding: 34px 40px 120px; max-width: 900px; }
	h1 { font-size: 30px; letter-spacing: -.02em; margin: 0 0 6px; }
	.lede { color: var(--muted); margin: 0 0 10px; }
	.stats { color: var(--muted); font-size: 13px; margin: 0 0 30px; }
	h2 {
		font-size: 23px; letter-spacing: -.01em; margin: 46px 0 6px;
		padding-top: 22px; border-top: 1px solid var(--line);
	}
	.chapter:first-of-type h2 { border-top: 0; padding-top: 0; margin-top: 26px; }
	.blurb { color: var(--muted); margin: 0 0 22px; }
	.action {
		border: 1px solid var(--line); border-radius: 13px; padding: 20px 22px;
		margin: 0 0 20px; background: var(--card); scroll-margin-top: 18px;
	}
	.action header { display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; }
	.action h3 { font-size: 18px; margin: 0; letter-spacing: -.01em; }
	.roles { display: flex; gap: 5px; flex-wrap: wrap; }
	.role {
		font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px;
		background: var(--accent-soft); color: var(--accent);
	}
	.summary { color: var(--muted); margin: 5px 0 14px; }
	.video { margin: 0 0 16px; }
	.video video {
		width: 100%; border-radius: 10px; border: 1px solid var(--line);
		background: #000; display: block;
	}
	.video.missing {
		font-size: 13px; color: var(--muted); padding: 13px 15px;
		border: 1px dashed var(--line); border-radius: 10px;
	}
	.steps { margin: 0; padding-left: 21px; }
	.steps li { margin: 0 0 6px; }
	.note {
		margin: 14px 0 0; padding: 11px 14px; font-size: 14.5px;
		background: var(--note); border-left: 3px solid var(--note-line); border-radius: 0 8px 8px 0;
	}
	code {
		background: var(--code); padding: 1px 5px; border-radius: 5px;
		font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
	}
	.hidden { display: none !important; }
	.empty { color: var(--muted); padding: 30px 0; }
	@media (max-width: 900px) {
		.wrap { grid-template-columns: 1fr; }
		.side { position: static; height: auto; border-right: 0; border-bottom: 1px solid var(--line); }
		main { padding: 24px 20px 80px; }
	}
	@media print {
		.side { display: none; }
		.video { display: none; }
		.action { break-inside: avoid; border-color: #ccc; background: none; }
	}
</style>
</head>
<body>
<div class="wrap">
	<nav class="side">
		<p class="brand">RMS manual</p>
		<p class="tagline">Every action, with a recording.</p>
		<input id="q" type="search" placeholder="Search actions…" autocomplete="off" />
		<div id="nav">{{NAV}}</div>
	</nav>
	<main>
		<h1>Restaurant Management System</h1>
		<p class="lede">What every screen does, and how to do each job on it.</p>
		<p class="stats">{{COUNT}} actions · {{VIDEOS}} recordings · built {{BUILT}}</p>
		<div id="content">{{BODY}}</div>
		<p class="empty hidden" id="empty">Nothing matches that search.</p>
	</main>
</div>
<script>
	// Search filters whole actions; a section with nothing left hides with them.
	var q = document.getElementById("q");
	var actions = Array.prototype.slice.call(document.querySelectorAll(".action"));
	var chapters = Array.prototype.slice.call(document.querySelectorAll(".chapter"));
	var links = Array.prototype.slice.call(document.querySelectorAll(".nav-link"));
	var empty = document.getElementById("empty");

	q.addEventListener("input", function () {
		var term = q.value.trim().toLowerCase();
		var shown = 0;
		actions.forEach(function (a) {
			var hit = !term || a.dataset.search.indexOf(term) !== -1;
			a.classList.toggle("hidden", !hit);
			if (hit) shown++;
		});
		chapters.forEach(function (c) {
			var any = c.querySelector(".action:not(.hidden)");
			c.classList.toggle("hidden", !any);
		});
		links.forEach(function (l) {
			var el = document.getElementById(l.dataset.id);
			l.classList.toggle("hidden", el ? el.classList.contains("hidden") : false);
		});
		empty.classList.toggle("hidden", shown > 0);
	});

	// Highlight the action currently on screen, and never play two clips at once.
	var seen = new Map();
	var io = new IntersectionObserver(function (entries) {
		entries.forEach(function (e) { seen.set(e.target.id, e.intersectionRatio); });
		var best = null, bestRatio = 0;
		seen.forEach(function (r, id) { if (r > bestRatio) { bestRatio = r; best = id; } });
		links.forEach(function (l) { l.classList.toggle("active", l.dataset.id === best); });
	}, { rootMargin: "-15% 0px -70% 0px", threshold: [0, 0.25, 0.5, 1] });
	actions.forEach(function (a) { io.observe(a); });

	document.addEventListener("play", function (e) {
		document.querySelectorAll("video").forEach(function (v) {
			if (v !== e.target) v.pause();
		});
	}, true);
</script>
</body>
</html>
`;

// ---------------------------------------------------------------------- write ---

mkdirSync(join(REPO, "docs"), { recursive: true });
writeFileSync(join(REPO, "docs/USER_MANUAL.md"), markdown());
mkdirSync(join(APP, "www"), { recursive: true });
writeFileSync(join(APP, "www/manual.html"), html());

const total = SECTIONS.reduce((n, s) => n + s.actions.length, 0);
const withVideo = SECTIONS.flatMap((s) => s.actions).filter((a) => hasVideo(a.id)).length;
console.log(`docs/USER_MANUAL.md and rms/www/manual.html written`);
console.log(`${total} actions, ${withVideo} with a recording`);
if (withVideo < total) {
	const missing = SECTIONS.flatMap((s) => s.actions)
		.filter((a) => !hasVideo(a.id))
		.map((a) => a.id);
	console.log(`missing clips: ${missing.join(", ")}`);
}
