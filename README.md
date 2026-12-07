# StockOps

Production MRP and inventory control for the plant floor: stock counts, recipes, production forecasts and purchase requests, replacing the shared spreadsheet. It implements the *Inventory Control Blueprint*: in-hand + pipeline stock, recipe-based capacity, par-level alerts, forecasts, pack-rounded purchase requests, role-based access and Excel import.

- **App:** Next.js 16.4 (Cache Components), responsive (phone layout below 960px, desktop at 960px and up), installable as a PWA, light, dark and mono themes (account menu, kept per device)
- **Backend:** Next.js Server Actions and API routes, PostgreSQL through Drizzle ORM, password sign-in with server-side sessions

## Run it on your computer

```bash
npm install
npm run dev            # http://localhost:3000
```

There's no database to install. Without `DATABASE_URL`, the app uses a built-in PostgreSQL (PGlite) stored in `.data/pglite` and creates its tables on first run. A new database is **empty**:

1. Open the app and choose **Create an organization**. You become its **owner** (an Admin who can't be removed). Tick *Start with sample data* to get a ready-made chocolate plant to try things with.
2. Add materials (or import your stock spreadsheet) and build products and recipes under **Setup**. The dashboard shows a checklist until this is done.
3. Open **Team** and create accounts for your Warehouse, Production and other Admin people. You choose their username and a temporary password (one is suggested) and hand those over. People change their own password from the account menu (click your name: bottom of the sidebar on desktop, top right on a phone).

There's no public sign-up: only an organization's owner or Admins can create accounts. Admins can also change roles, reset passwords and remove people.

Want a ready-made demo instead? `npm run db:seed-demo` creates "Demo Chocolate Plant" with `areyes` (owner), `msilva`, `tokafor` (Warehouse) and `pnair` (Production), all with password `demo1234`.

Start over with an empty database: stop the app and delete the `.data` folder.

## Install it as an app

StockOps is an installable app (PWA). It opens full screen from the home screen with its own icon.

- **Android (Chrome):** an **Install StockOps** banner appears on the dashboard and sign-in screen. Tap **Install**.
- **iPhone / iPad (Safari):** tap **How to install** in the banner. Then use Share → **Add to Home Screen**.
- **Desktop (Chrome / Edge):** the same banner, or the install icon in the address bar.
- **From the app:** the account menu (your name) also has **Install app**.

Phones can only install it when the site is served over **HTTPS**, so deploy it first (next section). On your own computer, `localhost` counts as secure, so you can try installing there.

## Put it online (no server to manage)

1. **Database:** create a free PostgreSQL database on [Neon](https://neon.tech) or [Supabase](https://supabase.com) and copy its connection string.
2. **Hosting:** import this repository into [Vercel](https://vercel.com) and add these environment variables:
   - `DATABASE_URL`: the connection string
   - `PLANT_TIMEZONE`: e.g. `Asia/Karachi`, so PO and delivery dates follow plant time
   - `APP_URL` (optional): your public address, used for link previews. On Vercel the production domain is detected automatically.
3. Deploy, open the site, and create your organization.

### Settings

| Variable | What it does |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string. Leave it out to use the built-in PGlite database |
| `PLANT_TIMEZONE` | Plant time zone for PO, delivery and batch dates (e.g. `Asia/Karachi`) |
| `APP_URL` | Public address for link previews and shared links. Defaults to the Vercel domain, then `http://localhost:3000` |
| `DATABASE_POOL_MAX` | Postgres connections per server instance (default 5) |
| `PGLITE_DIR` | Where the built-in database is stored (default `.data/pglite`) |
| `DEMO_MODE` | `true` turns on demo sign-in shortcuts and *Load sample data* in production (they're always on in development) |
| `SECURE_COOKIES` | `true` forces secure session cookies even when the proxy doesn't report HTTPS |

## Sharing

**Share StockOps** in the account menu opens the phone's share sheet (WhatsApp, Mail, Slack…) with the sign-in link, or copies it on a computer. On **Team**, the details for a new account can be shared the same way. Links shared anywhere show a StockOps preview card (the Open Graph images in `app/`), so set `APP_URL` if the site isn't on Vercel.

## Who can do what

The server enforces every rule below on every request, and keeps each organization's data completely separate from every other's.

| | Admin | Warehouse | Production |
| --- | :-: | :-: | :-: |
| Team accounts, roles, organization name and logo | ✓ | | |
| Products, recipes, materials, par levels, pack sizes | ✓ | | |
| See costs (batch cost, cost per kg and per case) | ✓ | | |
| Log stock (in-hand and pipeline), import stock sheets | ✓ | ✓ | |
| Raise purchase requests, receive deliveries | ✓ | ✓ | |
| Issue purchase request numbers | ✓ | | |
| Plan production and log batches | ✓ | | ✓ |
| Batch calculator | ✓ | | ✓ |
| See stock, purchase requests and production | ✓ | ✓ | ✓ |

- **Owner:** always an Admin and can't be demoted or removed.
- **Admins:** can't remove themselves or take Admin away from themselves.
- **Custom roles:** an Admin can create roles with any mix of the permissions above, and switch individual permissions on or off for one person, from Team. All permissions are listed in `lib/roles.ts`. Recipes and product specs stay with Admins even for a custom role with Setup.
- **View permissions:** seeing the stock position, purchase requests and production are three separate permissions. The built-in roles have all three; an Admin can switch any of them off (or leave only them on). Being able to change something always includes seeing it.
- **Costs:** Rs figures, on screen and in Excel exports, only go to people with *See costs*.

## Production houses

An organization can be split into production houses (Team → Production houses, Admins only). Each house is independent: its own materials, warehouse stock, recipes, purchase requests, plans and batch records.

- **Who works where:** only an Admin adds people to a house. People see and change only the houses they were added to, and are sent nothing about the others. What they can do inside a house still comes from their role and permissions. Someone not added to any house sees nothing.
- **Purchase requests per house:** for each person in a house, an Admin can set *View only* or *Can generate requests*. That setting wins over their role inside that house; left unset, their role decides.
- **Admins:** work in every house and switch between them at the top of the screen. Someone else with Team & roles manages only the people of their own house; roles and organization details stay with Admins.
- **First house:** takes over everything the organization already had. Later houses start empty.
- **Deleting a house:** deletes everything in it. The exception is the last house: its data is kept and the organization goes back to one plant.
- **Without houses:** the organization works as one plant, as before.

## How the numbers work (`lib/mrp.ts`)

- **Total available** = in-hand + pipeline
- **Free stock** = total − what committed plans still need
- **Can produce now** = the smallest (stock ÷ quantity per batch) across the recipe, rounded down to whole batches, then converted to cases. Process water is ignored.
- **Suggested order** = the larger of the shortfall against plans or against par, rounded **up** to whole supplier packs (e.g. 5.6 kg short in 5 kg packs → 2 packs, 10 kg)

When a PO is raised, the server recomputes these numbers from live stock. Quantities are never taken from the phone.

### Purchase requests

The **Purchase Requests** screen has three tabs: **Requests** (raise, receive and export them), **Material ordering** (below) and **Summary** (requests raised, received, closed and still open for a day, month or year).

### Raw material ordering (`lib/projection.ts`)

Under **Purchase Requests → Material ordering**, enter how many kg of each recipe still has to be produced. The projection is saved per product and shared by everyone in that production house; only people who can raise requests change it.

- **Requirement** = every recipe scaled to its projected kg, added up per material. Ingredients keep their recipe percentages; packaging is rounded up to whole pieces.
- **To request** = requirement − in-hand − open purchase requests − other pipeline stock, rounded **up** to whole supplier packs. Raising a request adds to pipeline, so pipeline is split in two and each part is subtracted only once.
- One tap raises a single purchase request for everything left, and the list can be exported to Excel.

## Production

The **Production** screen has four tabs:

- **Plan:** forecast batches (whole batches or a custom quantity) and see what in-hand stock covers.
- **Batches:** batch records for every run logged, with their batch numbers. Batches can be deleted.
- **Calculator:** scale a product's recipe to any batch size and export it (needs *Batch calculator*).
- **Reports:** production totals per product, exportable to Excel.

## Behind the scenes

- **Stock history:** every change to in-hand or pipeline stock is recorded in `stock_movements`: who, when, why (count, ± adjust, import, PO raised, delivery received, production run) and the new balance.
- **Logging a production run:** deducts the recipe from in-hand stock and counts the plan down. It's refused if in-hand stock doesn't cover the run.
- **Request numbers:** issued by an Admin or anyone an Admin gives *Issue PR numbers* to (Team). A request raised by anyone else waits without a number, and can't be received until it is issued. A number is never reused.
- **Receiving a PO:** each item is received in as many deliveries as it takes, each with a GRN number (`po_receipts`). What arrives moves from pipeline into in-hand; the balance stays in pipeline until it is received or force closed. The request closes once every item is fully received or force closed.
- **Excel import:** the phone reads the sheet and shows a preview. The server re-matches the rows against live data and applies only what that role may change (Warehouse: counts only). Imports can be undone.
- **Excel export:** stock, purchase requests, batches and reports download as `.xlsx`, built in the browser.
- **Organization logo:** uploaded from Team and served from `app/api/org-logo`.
- **Several people at once:** the app saves each tap immediately and shows the change before the server confirms. It refreshes when reopened and every minute, so everyone sees the same stock.

## Code map

| Path | What's there |
| --- | --- |
| `db/schema.ts` | Tables: organizations, users, sessions, custom roles, production houses and members, ingredients, products, recipe lines, forecasts, production runs and batches (with batch materials), purchase requests (`purchase_orders`), lines and receipts, stock movements. Every business table has `organization_id` (and `house_id` where it belongs to a house) |
| `drizzle/` | SQL migrations (generate new ones with `npm run db:generate` after changing the schema) |
| `db/index.ts`, `db/seed.ts` | Database connection (Postgres or PGlite), auto-migrate, sample data and the demo organization |
| `server/services.ts` | Every business rule and permission check |
| `server/actor.ts` | Who is asking: role, permissions and production house for each request |
| `server/session.ts`, `server/password.ts` | Sessions (httpOnly cookie, hashed token stored in the database) and scrypt password hashing |
| `app/actions.ts` | Server Actions: input validation (zod), session check, then the service |
| `app/api/snapshot`, `app/api/session`, `app/api/org-logo` | Read endpoints for the app |
| `lib/mrp.ts`, `lib/projection.ts`, `lib/production.ts` | Stock, ordering and batch math |
| `lib/roles.ts` | Built-in roles, permissions and per-house request access |
| `lib/share*.ts(x)`, `app/**/opengraph-image.tsx` | Share sheet and link preview images |
| `proxy.ts` | Sends signed-out visitors to sign-in |
| `lib/requests.ts`, `lib/export.ts`, `lib/importer.ts` | Purchase request status and summary, Excel export and import |
| `lib/store.ts` | The app's copy of the data: instant updates, then reconciled with the server |
| `app/(app)`, `app/(auth)`, `components/` | Screens |
| `tests/` | Tests for the MRP, projection and production math, migrations, permissions and every service, run against a real in-memory Postgres |

## Commands

```bash
npm run dev              # develop
npm run build && npm start
npm test                 # MRP + backend tests (Vitest)
npm run lint
npm run db:generate      # new migration after editing db/schema.ts
npm run db:migrate       # apply migrations now (also happens automatically)
npm run db:seed-demo     # create the demo organization (demo1234)
npm run user:password -- <username or email> <new password>   # reset someone's password and sign them out
```

## Not built yet

- **Password reset by email:** needs a mail provider (e.g. Resend or SES). For now "Forgot password" tells people to ask an Admin, who resets it from **Team**.
- **Push, email or WhatsApp alerts for below-par stock:** alerts show in the app today.
- **Limiting sign-in attempts:** worth adding before the app is reachable from the open internet.
