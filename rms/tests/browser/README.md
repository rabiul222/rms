# Browser tests

The Python suite proves the API contracts; this proves the **screens** actually work.
It found two defects the API tests could not:

1. The POS pre-filled payment onto whatever Mode of Payment sorted first — an
   unconfigured `Cheque` — so settlement failed at the very end of a sale. Every
   Python test passed `Cash` explicitly, so the bug was invisible to them.
2. `page.main.html()` destroyed the `.page-form` container Frappe prepends to
   `main`, so `page.add_field()` rendered the outlet picker into a detached node.
   With one outlet the auto-select hid it; with two you could not switch.

## Running

Needs the site up (see the plan's "Seeing the UI"), plus Node and a Chrome install.

Seed the outlet first. This used to work by accident — the Python suite commits as it
runs, so the demo data was just lying around afterwards — which meant these tests could
not run on a site the Python suite had not already touched. Now ask for it explicitly:

```bash
bench --site <site> execute rms.tests.seed_demo.seed
```

```bash
cd rms/tests/browser
npm install
npm test          # headed, ~350ms slow-mo, so you can watch it
npm run test:ci   # headless

npm run qa        # the full-surface sweep, headed
npm run qa:ci     # headless
```

Screenshots land in `shots/`. Overrides: `RMS_BASE`, `RMS_USER`, `RMS_PASS`, `RMS_OUTLET`.

## Three things live here, not two

`pos_flow.mjs` drives **one deep transactional journey** end to end — it is the suite that
proves a sale can actually be taken.

`qa_sweep.mjs` walks **every screen shallowly** (54 of them: 4 Desk pages, 21 DocType lists,
13 new-doc forms, 6 reports bare *and* filtered, the guest QR route) and answers six
questions on each: does the intended renderer mount (X-0), is the console clean (X-1), did
any request fail (X-2), does the layout hold (X-3), is every control reachable (X-4), is
anything unstyled (X-5). It is deliberately **non-destructive** — it never clicks Pay,
Submit, Delete, or anything else matching its `DESTRUCTIVE` denylist — so it is safe to
point at a seeded demo site. Findings land in `qa-report.json`; the charters it implements
are in [docs/QA_PLAN.md](../../../docs/QA_PLAN.md).

`manual/` is not a test suite at all — it drives the same screens to **record the user
manual's videos**, one clip per documented action, and generates `docs/USER_MANUAL.md` and
the page Frappe serves at `/manual`. It shares this directory because it shares the
problem: knowing how to log in, reach a screen, and tell when it is ready. See
[manual/README.md](manual/README.md).

**Unlike the two suites above, recording is destructive** — it settles bills, closes and
reopens shifts and fires tickets. Point it at a demo site only.

### The guest QR steps need a seeded outlet *and* an approval mode

`pos_flow.mjs` steps 34-39 open `/table?t=<token>` in a **separate browser context with no
session**, which is the only way to prove the page works unauthenticated. They assert the
order comes back at **docstatus 0 with no kitchen ticket**, then drive **Accept** on the
Active Orders board and re-check that it fired. Both halves matter: the first proves the
gate is closed, the second proves it opens.

If the outlet is set to `Menu + Ordering` the first assertion fails by design — the suite
expects the shipped default, `Menu + Ordering (Staff Approval)`.

Step 39 accepts either outcome — submitted on its own, or merged onto the table's existing
bill — because which one happens depends on what that table is already carrying by the time
the step runs.

### Tables must not overlap on the floor plan

`ensure_floor_and_tables` pins `pos_x`/`pos_y`, and it has to. Those are **pixels** despite
the DocType calling them percent offsets, a four-seat table is over 150px across, and two
tables left at the default 0,0 stack exactly — so the `.rms-floor-table` click at step 18
is intercepted by whichever renders on top and times out after 30s, on a step that has
nothing to do with positioning.

**Do not trust a sweep finding without reproducing it.** The first run raised 45 findings
and 44 were artifacts of the harness or of Frappe's own chrome. `docs/QA_FINDINGS.md` §3
records every one and why, so they are not re-chased.

Three things the sweep has to defend against, all learned the hard way:

- **`window.open` + `trigger_print=1` blocks headed Chrome indefinitely.** The KDS chit
  button reaches it via a printer TCP timeout. It hung a full run for 11 minutes. The sweep
  denylists `chit`/`print`/`reprint`, neutralises `window.print`/`window.open` in an init
  script, and puts a 120 s watchdog on every Desk page.
- **Child tables (`istable = 1`) have no list view**, so Frappe correctly 404s
  `desk_page.getpage` for them. Eight of those looked like CRITICALs.
- **Scope layout checks to `.layout-main-section`.** Unscoped, every screen reports the same
  ~33 zero-size `a.item-anchor` nodes, which are Frappe's collapsed sidebar, not ours.

## What it covers

Login → POS renders → open shift → build a cart (qty roll-up) → order type →
payment → invoice number → KDS board and ticket timers → floor plan and the table
action sheet → a new order reaching the KDS **without a reload**, plus a check that
no JS console errors were raised.

## Realtime caveat

Frappe's client only points at the socket.io port when `window.dev_server` is set;
otherwise it asks for `/socket.io` on the web port, which `bench serve` does not
proxy (production nginx does). In this dev setup the socket therefore does not
connect, and the run reports the KDS updating via its **poll fallback** instead of a
socket push. That fallback exists precisely because a kitchen screen must not go
silently blind if the socket drops — see `POLL_MS` in `rms_kds.js`.
