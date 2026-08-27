/**
 * Records one video per catalogued action.
 *
 * Every clip is independent: it opens its own browser context, sets up whatever state it
 * needs, films, and files the video under the action id. A failed take is discarded rather
 * than shipped, and the run continues — one broken scenario must not cost the other sixty.
 *
 *   node manual/record.mjs                # everything
 *   node manual/record.mjs pay            # one section
 *   node manual/record.mjs pay-cash       # one action
 *   RMS_HEADED=1 node manual/record.mjs   # watch it work
 */
import { writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { launch, signIn, Clip, VIDEO_DIR } from "./lib.mjs";
import { SECTIONS } from "./catalogue.mjs";

const here = dirname(new URL(import.meta.url).pathname);
const filter = process.argv[2];

const wanted = SECTIONS.flatMap((s) =>
	s.actions
		.filter((a) => !filter || s.id === filter || a.id === filter)
		.map((a) => ({ section: s, action: a })),
);

if (!wanted.length) {
	console.error(`nothing matches "${filter}"`);
	process.exit(1);
}

console.log(`recording ${wanted.length} clip(s) into ${VIDEO_DIR}\n`);

const browser = await launch();
const state = await signIn(browser);
const results = [];
const started = Date.now();

for (const { section, action } of wanted) {
	const t0 = Date.now();
	process.stdout.write(`  ${section.id}/${action.id} … `);
	const clip = await Clip.open(browser, action.id, {
		storageState: action.fresh ? undefined : state,
	});
	try {
		await action.record(clip, { state });
		const path = await clip.close();
		const secs = ((Date.now() - t0) / 1000).toFixed(1);
		results.push({ id: action.id, section: section.id, ok: true, seconds: +secs });
		console.log(`ok (${secs}s)`);
		if (!path) console.log(`     ! no video file produced`);
	} catch (e) {
		await clip.discard().catch(() => {});
		results.push({ id: action.id, section: section.id, ok: false, error: e.message });
		console.log(`FAILED — ${e.message.split("\n")[0].slice(0, 160)}`);
	}
}

await browser.close();

const ok = results.filter((r) => r.ok);
const bad = results.filter((r) => !r.ok);

writeFileSync(
	join(here, "manifest.json"),
	JSON.stringify(
		{ recorded: new Date().toISOString(), total: results.length, results },
		null,
		"\t",
	) + "\n",
);

console.log(
	`\n${ok.length}/${results.length} clips recorded in ${((Date.now() - started) / 1000 / 60).toFixed(1)} min`,
);
if (bad.length) {
	console.log(`\nfailed:`);
	bad.forEach((b) =>
		console.log(`  ${b.section}/${b.id} — ${b.error.split("\n")[0].slice(0, 200)}`),
	);
	process.exitCode = 1;
}
