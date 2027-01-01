# store.alinabun.com

The Alina Bun online store. Customers order buns, pay by BML transfer, and upload the slip.
The payment is confirmed automatically by claiming the slip's reference on the **BML Payments ledger**.

| | |
|---|---|
| **Live** | https://store.alinabun.com |
| **This repo** | the static website only (Vite + TypeScript, no framework) → GitHub Pages |
| **Backend** | Supabase project `vosokllmaifbcdfbfvdt`, schema `store`, edge function `store`. The code lives next to the Telegram bot in the private `alinabun` folder (`supabase/functions/store`, `supabase/migrations/2026101400000*_store*.sql`) and deploys with its `bin/sb deploy`. |

## Pages

```
index.html          /            order form
order/index.html    /order/?t=   the customer's receipt + payment page (t = secret status token)
admin/index.html    /admin/      managers (Supabase Auth email + password)
public/CNAME        store.alinabun.com
src/                page scripts, styles (brand tokens copied from alinabun-site), slip OCR parser
```

Real static pages with query params, so a refresh never 404s on Pages.
The browser never touches tables: everything goes through the `store` function.

`src/track.ts` is our own analytics on the two customer pages (the Visitors tab): a random id per phone and per visit
(cookies on .alinabun.com, shared with the other two sites), small batches to `POST /e`, never anything typed. Tag a tap
with `data-track="name"` to count it; links to other sites are counted by their host. The backend's `rules.ts`
`EVENT_PROPS` lists everything the pages may send.

## How an order flows

1. `/` → `create-order`. The customer drops a pin on the map (street or satellite; their own location shows as a
   blue dot) and may add directions. The server re-prices from `store.products`, checks the Malé cutoff (`order_cutoff_hour`, 18:00), the
   7-day booking window, off days and what's left (locked per date): before the cutoff the day before, a pre-order
   (max 50 buns per day and 50 per flavour, both editable); after it, and on the day, only the extras baked beyond
   the orders, and returns the order ID (`AB-7K4Q`) and the status token.
   Delivery is to an address or to a boat (picked from FollowMe's boat list, imported daily, plus the time it will
   be at the pin). Delivery is by Gaadiya, whose prices are the source of truth. The normal fee is a fixed amount per area
   (Malé, Hulhulé, Hulhumalé), kept in step by hand in admin Days → Ordering settings; the backend looks it up from the
   pin (`/delivery-fee`) and works it out again when the order is placed. Some customers have their own fee. Express
   (today, to an address) adds an extra the backend gets live from Gaadiya (`/express-fee`). Pickup is free.
   Customers choose a time: delivery is ASAP or after an hour from 9 AM to 10 PM; pickup is every half hour, 8 AM to 11 PM.
   Their details (name, phone, pin or boat) are saved only on their phone, with a list to pick from and a "Clear form" button.
2. `/order/?t=…` shows the bank details (the USD account and amount for USD orders, with a USD QR) and a PayMV QR for the total (scan with the BML app, or save it and scan
   from photos). The customer transfers, uploads a screenshot (compressed to 1600 px in
   the browser), and OCR (Tesseract, loaded only then) fills in the BML reference. The customer checks it and sends.
3. The server claims the reference on the ledger for **our own order total**, then posts the slip to the
   slips Telegram group, captioned with the order ID. The ledger's answer:

| Ledger says | Order becomes | Customer sees |
|---|---|---|
| 201 / 200 claimed | **paid** | "Paid, see you on Thu 16 Oct!" |
| 422 not received yet | **awaiting_bank**, retried every minute by pg_cron. After 30 min: flagged for review | "We're checking your payment with the bank…" (the page refreshes itself; "Check again" button) |
| 409 already used | back to **awaiting_payment** | "This payment reference has already been used…" (can upload again) |
| 422 underpaid | back to **awaiting_payment**, flagged | "We received MVR 100.00, but your order is MVR 120.00. Please message us…" Pay steps hidden so nobody pays twice. |
| claimed, but more than the total | **paid**, flagged "Overpaid MVR 30.00" | "We'll message you about the extra MVR 30.00." |

Slips stay in the private `slips` bucket for 24 hours, then an hourly job deletes them. The Telegram post is the
permanent copy: search the order ID in the slips group.

## Manager area (`/admin/`)

- **Orders**: filter by status, delivery date, "needs review"; search by order ID or phone. `/admin/?order=AB-7K4Q`
  opens one order (the Telegram caption links there).
- **Pack**: a day's orders by time, then Malé / Hulhumalé / other / boat / pickup. Tap an order to see its buns; tick several (or a whole time) to add them up for baking or packing.
- **Visitors**: our own analytics for this store, links.alinabun.com and alinabun.com. Visits per day and hour, where they came
  from (box QR code, Instagram, TikTok, Google…), the store step by step from opening it to paying, what stopped people
  (nothing on sale, today sold out, a sold-out bun, a closed day, delivery full, a pin outside the area, form and payment
  messages) and whether they left, buns wanted but sold out, taps on the links page and alinabun.com, phones and in-app
  browsers, page errors. Any phone that opens this admin page gets an `ab_staff` cookie and isn't counted.
- **New order**: past customers are suggested after 2 letters or digits of the name or phone; pick one to fill in both, or just keep typing. The time is optional. The order is posted to the Telegram group.
- **Add free buns** (on an order): gifts or complimentary buns, with a reason. They come out of what's left that day, the total stays the same, and Sales counts them as given away.
- **Order actions**:
  - **Mark paid (manual)**: for underpaid top-ups, other banks, cash. Enter the BML references to lock (each must already be in the bank records; a part-payment is locked at the amount the bank shows), or none for non-BML money. A note is required.
  - **Check bank again**
  - **Mark delivered**
  - **Cancel** (reason shown to the customer)
  - **Reject order** (fake orders)
  - **Clear review flag** (after you've refunded an overpayment, etc.)
- **Sales** (`/admin/?tab=sales&date=`): a day (default today) against the same weekday a week before: buns sold,
  revenue, orders, left over, not paid yet, per bun. Its month so far against the same days of the month before:
  the same numbers plus customers (new / came back), each day (sold, given away or not paid, left over), buns
  (sold out on how many days), average per weekday, where sales come from (website, Instagram and phone, shops),
  payments not made or not through, and month by month. Sold = paid orders by delivery day and paid shop invoices
  by invoice day; made = the higher of the baking plan and the bot's batches.
- **Production**: per bun for a day: the baking plan (editable here, or with /plan in the Telegram bot; both write
  the same plan), baked so far (bot /batch), pre-orders, extras sold, extras left, and paid / checking / not paid.
  Also the pre-order limit per day. The per-flavour limit is on each product.
  Today only: **Left over from …** shows each bun left over on the last baking day; lower any that aren't good any
  more and press **Put on sale today** (once a day). They're sold at the normal price; the rest count as given away.
  If today is an off day, **Open today** opens it.
- **Days**: ordering settings (pre-order limit per day, deliveries per day, minutes to pay before an unpaid order is
  cancelled and its buns released, pickup address, phone and map pin); weekly off days (Fri + Sat to start; a change starts 8 days out, after the days customers can already
  book) and one-time off days for any of the next 14 days; a weekly off day can be opened for just that date. Orders already placed for a day you close stay; cancel them if needed.
- Each order shows **📍 Open pin in Google Maps**; the slips Telegram caption has the same link.
- **Invoices**: invoices for buns placed in shops. Pick the shop and invoice date, enter buns sold and free (tasting)
  per bun, the shop price and the shop's profit per bun sold (default MVR 5). The shop owes (price − profit) × sold.
  Print or save as PDF, then mark paid (or void with a reason). Unpaid invoices show a PayMV QR code: the shop scans it
  in any Maldives bank app with the account and amount filled in, then sends you the payslip.
- **Customers**: phone, name, paid orders, buns bought, last order. Managers only.
- **Products**: name, price, description, on sale, order, photo (public `products` bucket).

### Add a manager

1. Supabase dashboard → **Authentication → Users → Add user** → email + password, tick **Auto Confirm User**.
2. In the `alinabun` folder:
   ```bash
   bin/sb db query --linked "insert into store.managers (user_id, email, name) select id, email, 'Alina' from auth.users where email = 'alina@example.com'"
   ```
3. Recommended: **Authentication → Sign In / Providers → turn off "Allow new users to sign up"**. Anyone not in
   `store.managers` gets 403 anyway.

Remove a manager: `delete from store.managers where email = '…'`.

## Setup

### Website

```bash
npm install
npm run dev        # http://localhost:5173 (needs .env.local, see below)
npm run build      # tsc + vite → dist/
npm test           # slip parser tests (Deno)
```

`.env.production` holds the two public build values: `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`. The anon key
is only used for manager sign-in; every table is closed to it. Get it from Supabase → **Project Settings → API Keys
→ anon**. For local dev, put the same keys (or a local backend) in `.env.local` (gitignored).

### Deploy (Pages)

Push to `main`. `.github/workflows/pages.yml` builds and deploys `dist/` (it includes `CNAME`).
One-time: repo **Settings → Pages → Source: GitHub Actions**, custom domain `store.alinabun.com`, **Enforce HTTPS**.
DNS: `CNAME store → alinabun.github.io` (already set).

### Backend (in the `alinabun` folder)

`.env` needs, in addition to the bot's values:

| Key | What |
|---|---|
| `BAKERY_SERVICE_KEY` | the ledger key for the `bakery` service (BMLPayments: `bin/sb service add bakery`). Server-side only. |
| `SLIPS_CHAT_ID` | the slips Telegram group: add the bot, send `/whoami` there |
| `ALLOWED_ORIGINS` | optional, default `https://store.alinabun.com,http://localhost:5173` |

Then `bin/sb deploy`. That pushes secrets, runs migrations, deploys `telegram-bot` and `store`, and gives pg_cron the
store URL (Vault `alinabun_store_url`).

Bank details, cutoff hour and daily capacity live in `store.app_config` (change them without a deploy):

```bash
bin/sb db query --linked "update store.app_config set value = '250' where key = 'daily_capacity_buns'"
```

### Testing payments

Never test with a real customer's reference: a claim is permanent. Pay yourself small amounts, e.g. set a test
product's price to 0.10 MVR, or test against the ledger's `test` service.

Backend tests (real Postgres, ledger/Telegram/Storage faked):

```bash
cd supabase/functions/store
deno task check
TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/postgres deno task test
```
