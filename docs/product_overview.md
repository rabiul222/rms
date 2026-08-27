# Restaurant Management for ERPNext

Most restaurants running ERPNext end up with two sets of books: a till that takes the money
and a ledger that hears about it later. RMS removes the gap. It gives a restaurant the
screens it actually works on — a point of sale, a floor plan, a kitchen display — and posts
every one of them straight through ERPNext, so the sale becomes a `Sales Invoice` and the
plate of food becomes a `Stock Entry` the moment they happen. Once it is installed, the
shift you closed at midnight is already the revenue and the food cost you report on in the
morning, with no nightly re-keying.

## Who it's for

- **Restaurant owners and managers** — one place to see what sold, what it cost to make,
  which tables turned and where the cash went, without exporting anything.
- **Cashiers and waiters** — a till that stays usable during service, keeps a table's rounds
  together, splits a bill, and survives the router dropping mid-shift.
- **Kitchen staff** — a station display that only shows the items that station cooks, in
  the order they were fired.
- **Accountants and stock controllers** — ERPNext documents, produced by trade rather than
  reconstructed from it.

## Key capabilities

### 🎯 Point of sale that survives service
`RMS POS Shift Session` opens a till against an outlet and a cashier, and every order runs
through `RMS Order` with its own items, modifiers and payments. Bills split, tenders mix,
and a page that is already open keeps taking orders with the network down — queuing them
locally and replaying them on reconnect, with idempotency keys so a double sync cannot
double-charge. The guest gets a provisional receipt marked `NOT A TAX INVOICE` until the
real one is issued.

### 💾 Recipes that move real stock
Cost a dish once in `RMS Recipe` with its `RMS Recipe Ingredient` lines, and every sale of
that dish depletes its ingredients as a `Stock Entry`. Food cost stops being a monthly
estimate and inventory stops drifting away from the shelf. The **Stock Variance** and
**Menu Engineering** reports read straight off the same data.

### 🔌 A floor and a kitchen that talk to each other
`RMS Floor Area` and `RMS Dining Table` give you a drawn floor you can seat, transfer and
merge from. `RMS KDS Station` routes items to the right screen by item group, and
`RMS KDS Ticket` tracks each one from fired to served. `RMS Reservation` and `RMS Waitlist`
book against the same floor, so a held table is visibly held.

### 🧾 Tips, shifts and loyalty
`RMS Staff Shift` records who worked, `RMS Tip Pool` distributes the pooled tips across
them, and `RMS Shift Payment Reconciliation` closes the till against what was actually
counted. Returning guests are identified and accrue against their spend.

### 📱 QR ordering from the guest's own phone
Each table exposes a public ordering page, scoped by `RMS Outlet QR Item Group` to only the
categories the outlet chooses to publish. Orders land on the same floor plan and the same
kitchen display as anything a waiter enters.

### 🖨 Thermal printing
`RMS Printer` drives 80mm receipt and kitchen-ticket layouts per station, so the pass and
the till print what each of them needs.

## How it fits with ERPNext

RMS is a layer on top of ERPNext, not a replacement for any part of it.

| It creates | It reads |
|---|---|
| `Sales Invoice` — one per completed sale | `Item`, `Item Group` — your menu |
| `Payment Entry` — against those invoices | `Customer` — guests and the outlet default |
| `Stock Entry` — recipe depletion on sale | `Warehouse`, `Company`, `Cost Center` |
| | `POS Profile`, `Mode of Payment`, `Price List` |
| | `Sales Taxes and Charges Template` |

**RMS never writes money or stock directly.** It has no ledger of its own — every figure it
shows is an ERPNext document you can open, audit and correct through the usual channels. It
does not replace ERPNext Accounts, Stock or Selling, and it does not require `hrms` or the
standalone `crm` app; if you want payroll or a sales pipeline, install those alongside.

## Requirements

| | |
|---|---|
| Frappe | `>=16.0.0,<17.0.0` |
| Required apps | `erpnext` (v16) |
| Site type | Frappe Cloud or self-hosted |
| Setup prerequisite | ERPNext's setup wizard must have been run, so the site has a Company, Warehouse, Fiscal Year and Price List to post against |

> ERPNext must be installed on the site **before** RMS. `bench get-app` does not fetch an
> app's dependencies — it prints `Ignoring dependencies` and carries on, and the install
> then fails with `No module named 'erpnext'`.

### A note on "offline"

RMS is a Frappe Desk app, so it does not run offline in the general sense. What is
supported is the mid-service outage: a page already open keeps trading and replays on
reconnect. A hard reload during an outage shows a blank page until the network returns, and
queued orders live in that browser profile — clearing site data loses unsynced sales.
Offline there is no price or stock validation and no table locking. A POS that survives
days disconnected needs a Service Worker and a separate frontend, and is not planned.

## Support

MD. Rabiul Islam — rabiul737@gmail.com
