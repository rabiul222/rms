### RMS

Restaurant Management System for [Frappe](https://frappeframework.com) v16 — POS with
session handling, floor plan, kitchen display, recipe-driven stock depletion, reservations,
shifts with tip pooling, guest loyalty, thermal printing and QR table ordering. Every sale
posts through ERPNext as a `Sales Invoice`, and every recipe depletes stock as a
`Stock Entry`; RMS never writes money or stock directly.

### Requirements

**Frappe v16 and ERPNext v16 — and nothing else.** RMS does not depend on `hrms` or the
standalone `crm` app; if you want payroll or a sales pipeline, install those alongside.

### Installation

ERPNext must be present in the bench *before* installing RMS. `bench get-app` does not
fetch an app's dependencies — it prints `Ignoring dependencies` and continues, and the
install then fails with `No module named 'erpnext'`.

```bash
cd $PATH_TO_YOUR_BENCH

bench get-app erpnext --branch version-16
bench get-app $URL_OF_THIS_REPO --branch main

bench --site $YOUR_SITE install-app erpnext
bench --site $YOUR_SITE install-app rms
```

Then run ERPNext's setup wizard to create your Company, or RMS will have no company,
warehouse, fiscal year or price list to post against.

### Commissioning a restaurant

**[docs/OPERATIONS.md](docs/OPERATIONS.md) takes you from a fresh install to taking
orders** — company setup, the outlet, the menu and recipes, the floor plan, kitchen
routing, an on-site checklist for printers, cash drawer, QR cards and staff roles, then
daily open/close, backup and restore, and a symptom-to-cause table for when something
breaks. Written for an operator, not a developer.

Want to see it running first? There is a demo restaurant — two outlets, a photographed
menu, costed recipes, a laid-out floor and a fortnight of trade:

```bash
python3 -m rms.setup.demo_images        # from apps/rms, on the host — fetches dish photos
bench --site $YOUR_SITE execute rms.setup.demo_data.seed
```

### Offline behaviour — read before evaluating

RMS is a Frappe Desk app, so **it does not run offline in the general sense.** What is
supported is the *mid-service outage*, and it is worth knowing exactly where the line is:

- A POS page **already open** keeps working with the network down — you can build orders
  and take payment.
- Those sales queue on that terminal and post automatically when the link returns.
  Idempotency keys make replay safe, so a double sync cannot double-charge.
- The guest gets a **provisional receipt**: 80mm, printed from the terminal, marked
  `NOT A TAX INVOICE` and carrying a reference instead of an invoice number. The real
  invoice is issued when the order syncs, and the cashier is offered it then.
- **A hard reload during an outage shows a blank page**, and there is no recovery from that
  until the network returns.
- Queued orders live in that browser profile; clearing site data loses unsynced sales.
- Offline there is no price or stock validation and no table locking — two disconnected
  terminals can seat the same table, and the later replay wins.

A POS that survives days disconnected needs a Service Worker and a separate frontend, and
is **not planned**. That was measured, not assumed.

### Contributing

This app uses `pre-commit` for code formatting and linting. Please [install pre-commit](https://pre-commit.com/#installation) and enable it for this repository:

```bash
cd apps/rms
pre-commit install
```

Pre-commit is configured to use the following tools for checking and formatting your code:

- ruff
- eslint
- prettier
- pyupgrade
### CI

This app can use GitHub Actions for CI. The following workflows are configured:

- CI: Installs this app and runs unit tests on every push to `main` and on every pull request.
- Linters: Runs [Frappe Semgrep Rules](https://github.com/frappe/semgrep-rules) and [pip-audit](https://pypi.org/project/pip-audit/) on every pull request.


### License

mit
