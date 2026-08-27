# Restaurant Management for ERPNext — User Guide

> This guide assumes the app is already installed on your site. On Frappe Cloud,
> installation is handled for you — but ERPNext must be on the site first, and you must
> have completed ERPNext's setup wizard so a Company, Warehouse, Fiscal Year and Price List
> exist. RMS has nothing to post against without them.

Everything below lives under the **RMS** workspace in the Desk sidebar.

## Getting started

1. **Create the outlet** — `RMS Restaurant Outlet` is the root record; nothing else works
   without it. Set the Company, Warehouse and Currency, then the defaults the till will use
   (Default Customer, POS Profile, Selling Price List, Default Mode of Payment).
2. **Build the menu** — RMS sells ERPNext `Item` records grouped by `Item Group`, priced by
   `Item Price`. If your menu is already in ERPNext, you are done; if not, create the items
   under a food-and-drink item group tree.
3. **Lay out the floor** — create `RMS Floor Area` records (Ground Floor, Terrace), then an
   `RMS Dining Table` per table, each pointing at its area.
4. **Route the kitchen** — create one `RMS KDS Station` per screen and list the item groups
   it cooks under **Routed Item Groups**. Mark one station **Is Fallback Station** so an
   item that matches nothing still reaches somebody.
5. **Open the till** — from the RMS workspace, open the **POS** page, pick the outlet and
   start a shift. You are trading.

> **Tip:** Want to see it working before you configure anything? The repo ships a demo
> restaurant — two outlets, a costed menu, a laid-out floor and a fortnight of trade —
> seeded with `bench --site $SITE execute rms.setup.demo_data.seed`.

## Setup

### RMS Restaurant Outlet

| Field | What it controls | Recommended |
|---|---|---|
| `company` | Which ERPNext company every invoice posts to | Your operating company |
| `warehouse` | Where recipe depletion takes stock from | The kitchen store, not a virtual parent |
| `default_customer` | The walk-in guest on an unnamed bill | A dedicated "Walk-in Customer" |
| `pos_profile` | Tenders, taxes and defaults the till inherits | One profile per outlet |
| `selling_price_list` | Which prices the menu shows | Your dine-in list |
| `auto_submit_sales_invoice` | Whether the invoice submits on payment or is left draft | `On` once you trust the setup |
| `deplete_stock_on_sale` | Whether recipes move stock as items sell | `On` — this is the point of recipes |
| `apply_service_charge` / `service_charge_percentage` | Adds a service charge line to the bill | Per local practice |
| `service_charge_account` / `tip_payable_account` / `cash_variance_account` | Where those three land in the ledger | Set all three before your first close |
| `qr_self_order_mode` | Whether guests can order from the table QR at all | `Off` until the menu is final |
| `qr_limit_categories` / `qr_item_groups` | Restricts QR ordering to chosen categories | Publish drinks and mains, hold back prep-heavy items |

> **Set the three accounts before your first shift close.** Service charge, tips and cash
> variance have nowhere to post without them, and the close will stop half-finished.

### RMS KDS Station

| Field | What it controls | Recommended |
|---|---|---|
| `outlet` | Which outlet's tickets reach this screen | The outlet it physically sits in |
| `item_groups` | Which item groups route here | Hot kitchen: mains; Bar: drinks |
| `is_default` | Catches items that match no other station | Exactly one station per outlet |
| `is_active` | Take a screen out of service without deleting it | `On` |

## Daily workflows

### Taking an order

1. Open the **POS** page and start a shift if one is not already open.
2. Pick the table from the **Floor** page, or start a counter order without one.
3. Add items; use modifiers for "no onions" and the like. Each round you fire goes to the
   kitchen as an `RMS KDS Ticket` and appears on the station screen that owns those items.
4. Take payment — split the bill or mix tenders as needed. On payment RMS creates the
   ERPNext `Sales Invoice`, and if `deplete_stock_on_sale` is on, the `Stock Entry` for the
   recipes behind those items.

> **Tip:** A table's rounds stay on one order. Fire the starters, then add mains to the same
> order rather than opening a second one, or the bill arrives in pieces.

### Running the kitchen

1. Open the **KDS** page on the station's screen and select the station.
2. Tickets arrive in fired order. Move each one on as it is cooked and then passed.
3. The **RMS Kitchen Display** report gives the same queue as a printable list when a screen
   is unavailable.

### Closing a shift

1. From the POS page, close the shift.
2. Count the drawer and enter what is actually in it. `RMS Shift Payment Reconciliation`
   records the difference and posts it to the cash variance account — do not adjust the
   count to make it balance; the variance is the number you want to see.
3. If you pool tips, create or complete the `RMS Tip Pool` for the shift so it distributes
   across the `RMS Staff Shift` records of the people who worked it.
4. Check **RMS Daily Sales Summary** before you leave.

### Reservations and the waitlist

1. Create an `RMS Reservation` against a table and a time; the floor plan shows it held.
2. When the room is full, add walk-ins to `RMS Waitlist` and seat them from there as tables
   free up.

### QR table ordering

1. Set `qr_self_order_mode` on the outlet and choose which item groups to publish.
2. Print each table's QR from its `RMS Dining Table` record and put it on the table.
3. Guest orders arrive on the same floor plan and kitchen display as staff-entered ones.
   Watch the **RMS QR Orders** report while you are getting used to it.

## Reports

- **RMS Daily Sales Summary** — what the day took, by outlet, tender and category.
- **RMS Menu Engineering** — which dishes are worth their place on the menu, by margin
  against popularity.
- **RMS Stock Variance** — where the shelf and the recipes disagree, which is usually
  waste, theft or a wrong recipe.
- **RMS Reorder Suggestions** — what to buy before you run out, from actual depletion.
- **RMS Void and Discount Audit** — every void and discount, with who did it. Read this
  weekly.
- **RMS Active Orders** — what is open right now.
- **RMS Kitchen Display** — the station queue as a report.
- **RMS QR Orders** — what guests ordered themselves.

## Permissions

RMS ships four roles. Assign them in **User** → *Roles*.

| Role | Can do |
|---|---|
| `RMS Manager` | Everything: outlets, recipes, pricing, shift closes, tip pools, voids and every report |
| `RMS Cashier` | Open and close their own till, take orders and payment, split bills |
| `RMS Waiter` | Take orders, seat and transfer tables, manage reservations and the waitlist |
| `RMS Kitchen Staff` | The kitchen display only — see tickets and move them on |

Users also need ERPNext's own permissions for anything they open outside RMS — a cashier
who should be able to inspect an invoice needs the relevant Accounts role too.

## Troubleshooting

**Install fails with `No module named 'erpnext'`**
ERPNext is not on the bench. `bench get-app` does not fetch dependencies — it prints
`Ignoring dependencies` and carries on. Install ERPNext first, then RMS.

**"No outlet configured" when opening the POS**
No `RMS Restaurant Outlet` exists, or the one that does is not `is_active`. Create or
activate it.

**Items sell but stock never moves**
Either `deplete_stock_on_sale` is off on the outlet, or the item has no `RMS Recipe`. An
item with no recipe has nothing to deplete — that is expected for a bought-in bottle, not
for a cooked dish.

**Tickets never reach a kitchen screen**
The item's item group is not listed under **Routed Item Groups** on any station, and no
station is marked **Is Fallback Station**. Set a fallback station per outlet.

**Shift close stops partway**
One of the service charge, tip payable or cash variance accounts is unset on the outlet.
Fill all three and close again.

**The POS went blank during an outage**
A hard reload while offline cannot recover — the page has to be re-fetched. Wait for the
network and reload. Orders queued before the reload are held in that browser profile and
sync when it returns; do not clear site data, which discards them.

**Two terminals seated the same table**
Expected while offline — there is no table locking without the server, and the later replay
wins. Reconcile the two orders manually once both have synced.

## Getting help

- 🐞 [Open an issue](https://github.com/rabiul222/rms/issues)
- 🏢 rabiul737@gmail.com
