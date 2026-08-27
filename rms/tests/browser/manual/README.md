# The user manual, and the recorder that keeps it honest

`docs/USER_MANUAL.md` and the page Frappe serves at **`/manual`** are both generated from
the catalogue in [sections/](sections/). The video beside each action is recorded by driving
the real application in a real browser.

That is the whole point. A manual written by hand rots silently: a control gets renamed, the
screenshot stays, and nobody finds out until an operator does. Here, a renamed control
**fails the recording**, and an action that is documented but never filmed shows up in the
build output as a missing clip.

## Running it

```bash
cd rms/tests/browser
npm install

node manual/record.mjs                          # re-record every clip (~25 min)
node manual/record.mjs pay                      # one section
node manual/record.mjs pay-cash                 # one action
RMS_HEADED=1 node manual/record.mjs pay-cash    # watch it being filmed

node manual/build.mjs                           # regenerate the manual from the catalogue
```

The site must be up and seeded. `rms.setup.demo_data.seed` is what these clips were filmed
against — it is the only seeder with photographed dishes, and a menu grid of grey initials
makes a poor manual. `rms.tests.seed_demo.seed` is enough for the flows but looks bare.

Overrides: `RMS_BASE`, `RMS_USER`, `RMS_PASS`, `RMS_OUTLET`, `RMS_MANUAL_VIDEOS`.

## Recording is destructive

Clips settle open bills, close and reopen shifts, fire kitchen tickets, move tables and
create records. **Point it at a demo site, never at a live one.** This is a stronger warning
than `qa_sweep.mjs` carries: that suite is deliberately non-destructive, this one cannot be.

Two consequences worth knowing:

- **`Close a shift` settles every open bill first.** A shift will not close while anything
  is unsettled — correct behaviour, and the reason that clip cannot be filmed on a busy
  site without clearing the decks first.
- **Kitchen clips fire a fresh round before filming.** The KDS warns at five minutes and
  goes critical at ten, so a board seeded earlier is entirely red and reads as a fault.

## How a clip is built

Each action's `record(clip)` gets a `Clip` — a browser context with video recording on, an
injected caption bar and a synthetic cursor. Three things in [lib.mjs](lib.mjs) exist
because a screen recording is not a test run:

- **The cursor is drawn in the page.** Playwright's mouse is real input, and real input is
  not composited into the recorded frames — a video of a click otherwise looks like the
  page changing on its own. A DOM cursor is driven alongside the real one, with a ripple
  on click.
- **The caption is in the page too.** Anything outside the page is outside the recording,
  and burning captions in afterwards would need ffmpeg, which this repo does not depend on.
  It is a pill in the bottom-left, not a bar across the foot of the screen, because the POS
  puts **Send to Kitchen** and **Pay** in the bottom-right corner and a full-width strip hid
  exactly the two controls most clips exist to show. It flips to the top by itself when a
  step drives something underneath it.
- **Pacing is explicit.** `slowMo` paces input but not the app's own transitions, so every
  step holds for a readable interval. A clip that races is worse than no clip.

### Two traps this harness already pays for

- **`rms.api.pos.get_active_shift` is not whitelisted.** It reads like the obvious way to
  ask whether a till is live, and calling it over `frappe.call` fails on permissions —
  which took down all 33 clips that needed a shift on the first full run. `openShift()` in
  [helpers.mjs](helpers.mjs) reads the DocType instead.
- **`count()` counts hidden nodes.** Frappe keeps dropdown items and dismissed dialogs in
  the DOM, so `if (await x.count())` is not the guard it looks like, and `.first()` will
  happily select something invisible and then wait out its timeout. Use `seen()` / `isSeen()`.

## Each clip sets up its own state

Clips are **not** chained. A clip that needs an unpaid bill on a table makes one, through
the same published API the screens use, and starts filming from a known position.

Chaining would mean a single failure silently corrupts every clip after it, and re-recording
one action would mean re-recording the whole manual.

## Adding an action

Add an entry to the right file in [sections/](sections/):

```js
{
	id: "kebab-case-id",              // also the video filename
	title: "What the user is doing",
	roles: ["Cashier"],               // who this is for
	summary: "One line.",
	steps: ["Numbered prose.", "…"],  // the written manual
	notes: ["Gotchas, in **bold** where they bite."],
	record: async (clip) => { … },    // what gets filmed
}
```

Then `node manual/record.mjs <id>` and `node manual/build.mjs`.

The written `steps` and the filmed `say()` captions are close but deliberately not forced to
match one-to-one — a single written step sometimes needs two moves on screen. That is why
the caption badge carries the step number alone and never "3 of 6".

## Where the files go

| Written | What it is |
| --- | --- |
| `docs/USER_MANUAL.md` | the written manual, reviewable in a pull request |
| `rms/www/manual.html` | the browsable page, served by Frappe at **`/manual`** |
| `rms/public/manual/videos/*.webm` | one clip per action, served at `/assets/rms/manual/videos/` |

Both generated files are **build output** — edit the catalogue, not them. The page is
deliberately self-contained: no CDN font, no external stylesheet, no script but its own. A
manual that only renders with an uplink is useless in exactly the situation where someone
reaches for it.

The videos reach `/assets/rms/…` the same way every other file under `rms/public/` does —
symlinked in development, copied by `bench build` in production. Nothing extra is needed to
publish them, but note that `bench build` will be copying ~107 MB.

## Repo weight

The video set is roughly **107 MB** — 57 clips at about 1.9 MB each. The rest of the app's
entire history is about 5 MB, so committing these makes the repository roughly twenty times
larger, and git history is not something you undo without a rewrite.

**So this is a decision, and it has not been made here.** The clips are on disk and
untracked. Two ways to go:

- **Commit them.** `/manual` then works on a fresh clone and ships to operators with the
  app, which is the point of putting it at a route rather than in a wiki. Pay the 107 MB
  once.
- **Ignore them** and regenerate on demand:

  ```gitignore
  rms/public/manual/videos/
  ```

  The page degrades cleanly — each action renders a "no recording yet" placeholder naming
  the command that produces it — but a fresh clone has a manual with no video in it until
  someone runs the recorder against a seeded site.

If clone size is the worry but the videos should still ship, the third option is git-lfs,
which keeps the history light and costs a `git lfs install` on every machine that clones.
