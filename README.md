<p align="center">
  <img src="rms/public/images/logo.png" width="120" alt="RMS logo">
</p>

# Restaurant Management for ERPNext

**RMS** is restaurant management for ERPNext: POS with offline-resilient billing, floor
plan, kitchen display, recipe stock depletion and QR table ordering. Every sale posts
through ERPNext as a `Sales Invoice`, and every recipe depletes stock as a `Stock Entry`;
RMS never writes money or stock directly, so the shift you closed at midnight is already
the revenue and food cost you report on in the morning.

📖 **[Documentation](https://rabiul222.github.io/rms/)** ·
[Product overview](https://rabiul222.github.io/rms/#overview) ·
[User guide](https://rabiul222.github.io/rms/#guide)

### ✨ Key Features

- **🎯 Point of sale**: Shift sessions, split bills, mixed tenders and per-item modifiers.
  A page already open keeps trading through a network outage and replays on reconnect,
  with idempotency keys so a double sync cannot double-charge.
- **💾 Recipe-driven stock**: Cost a dish once in `RMS Recipe`; every sale depletes its
  ingredients as a `Stock Entry`, so food cost and inventory follow trade.
- **🪑 Floor plan**: Draw areas and tables, then seat, transfer and merge from a live board.
- **🔥 Kitchen display**: Route items to stations by item group and track each ticket from
  fired to served.
- **📅 Reservations and waitlist**: Book against the floor plan and manage walk-ins when the
  room is full.
- **💰 Shifts, tips and loyalty**: Open and close tills, reconcile payments per session,
  distribute a tip pool, and accrue returning guests against their spend.
- **📱 QR table ordering**: A per-table public page scoped to the item groups the outlet
  chooses to publish.
- **🖨 Thermal printing**: 80mm receipt and kitchen-ticket layouts per station.
- **📊 Eight reports**: Daily sales, menu engineering, stock variance, reorder suggestions,
  void and discount audit, active orders, kitchen display and QR orders.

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

### 🛠 Usage

Everything below lives under the **RMS** workspace in the Desk sidebar.

1. **Create the outlet** — `RMS Restaurant Outlet` is the root record. Set Company,
   Warehouse and Currency, then the till defaults (Default Customer, POS Profile, Selling
   Price List, Default Mode of Payment) and the service charge, tip payable and cash
   variance accounts.
2. **Build the menu** — RMS sells ERPNext `Item` records grouped by `Item Group` and priced
   by `Item Price`. Cost the cooked ones with `RMS Recipe`.
3. **Lay out the floor** — an `RMS Floor Area` per room, an `RMS Dining Table` per table.
4. **Route the kitchen** — an `RMS KDS Station` per screen, listing the item groups it
   cooks. Mark one station as the fallback so unmatched items still reach somebody.
5. **Open the till** — open the **POS** page, pick the outlet, start a shift and trade.

The **[user guide](https://rabiul222.github.io/rms/#guide)** covers each of these in full,
plus daily open/close, the reports and a symptom-to-cause troubleshooting table. Written
for an operator, not a developer.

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


### 🛡 Support

- 🌟 Star the repository if you find it useful.
- 🐞 Open an [Issue](https://github.com/rabiul222/rms/issues) on GitHub.
- 🏢 Contact **MD. Rabiul Islam** at [rabiul737@gmail.com](mailto:rabiul737@gmail.com) for
  professional support.

### License

mit
