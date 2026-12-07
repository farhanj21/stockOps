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
   - `APP_URL` (optional): the public address used in link previews. Detected automatically on Vercel.
3. Deploy, open the site, and create your organization.

All settings are listed in `.env.example`.

## Who can do what

The server enforces every rule below on every request, and keeps each organization's data completely separate from every other's.

| | Admin | Warehouse | Production |
| --- | :-: | :-: | :-: |
| Team accounts, roles, organization name and logo | ✓ | | |
| Products, recipes, mix %, materials, par levels, pack sizes | ✓ | | |
| See material costs (batch cost, cost per kg, cost per case) | ✓ | | |
| Log stock (in-hand and pipeline), import stock sheets | ✓ | ✓ | |
| Raise purchase requests, receive deliveries | ✓ | ✓ | |
| Issue purchase request numbers | ✓ | | |
| Plans, production runs and batch records | ✓ | | ✓ |
| Batch calculator | ✓ | | ✓ |
| See stock, purchase requests and production | ✓ | ✓ | ✓ |

- **Owner:** always an Admin and can't be demoted or removed.
- **Admins:** can't remove themselves or take Admin away from themselves.
- **Custom roles:** an Admin can create roles from any mix of the permissions above (Team), and switch single permissions on or off for one person. Recipes and product specs stay with Admins even for a custom role with Setup.
- **View permissions:** seeing the stock position, purchase requests and production are three separate permissions. The built-in roles have all three; an Admin can switch any of them off (or leave only them on) for a custom role or for one person, from Team. Being able to change something always includes seeing it.

## Production houses

An organization can be split into production houses (Team → Production houses, Admins only). Each house is independent: its own materials, warehouse stock, recipes, purchase requests, plans and batch records.

- **Who works where:** only an Admin adds people to a house. People see and change only the houses they were added to, and are sent nothing about the others. What they can do inside a house still comes from their role and permissions, except purchase requests: per house, an Admin can set someone to *View only* or *Can generate requests*, which wins over their role. Someone not added to any house sees nothing.
- **Admins:** work in every house and switch between them at the top of the screen. Someone else with Team & roles manages only the people of their own house; roles and organization details stay with Admins.
- **First house:** takes over everything the organization already had. Later houses start empty.
- **Deleting a house:** deletes everything in it. The exception is the last house: its data is kept and the organization goes back to one plant.
- **Without houses:** the organization works as one plant, as before.

## How the numbers work (`lib/mrp.ts`)

- **Total available** = in-hand + pipeline
- **Free stock** = total − what committed plans still need
- **Can produce now** = the smallest (stock ÷ quantity per batch) across the recipe, rounded down to whole batches, then converted to cases. Process water is ignored.
- **Suggested order** = the larger of the shortfall against plans or against par, rounded **up** to whole supplier packs (e.g. 5.6 kg short in 5 kg packs → 2 packs, 10 kg)

### Ordering from a production projection (`lib/projection.ts`)

Under **Purchase Requests**, enter how many kg of each product the house has to make. StockOps scales every recipe to that weight (ingredients keep their recipe %, packaging is rounded up to whole pieces), adds up the requirement per material, then:

- **To request** = requirement − in-hand − still awaited on open purchase requests − other pipeline stock, rounded **up** to whole supplier packs
- One tap raises a single purchase request for everything left, and the sheet can be exported to Excel.

When a PO is raised, the server recomputes these numbers from live stock. Quantities are never taken from the phone.

## Behind the scenes

- **Stock history:** every change to in-hand or pipeline stock is recorded in `stock_movements`: who, when, why (count, ± adjust, import, PO raised, delivery received, production run) and the new balance.
- **Logging a production run:** deducts the recipe from in-hand stock and counts the plan down. It's refused if in-hand stock doesn't cover the run.
- **Request numbers:** issued by an Admin or anyone an Admin gives *Issue PR numbers* to (Team). A request raised by anyone else waits without a number, and can't be received until it is issued. A number is never reused.
- **Receiving a PO:** each item is received in as many deliveries as it takes, each with a GRN number (`po_receipts`). What arrives moves from pipeline into in-hand; the balance stays in pipeline until it is received or force closed. The request closes once every item is fully received or force closed.
- **Excel import:** the phone reads the sheet and shows a preview. The server re-matches the rows against live data and applies only what that role may change (Warehouse: counts only). Imports can be undone.
- **Production records:** batches made are kept with the materials they used, and the Production tab reports them by product and month. Batches can be edited or deleted.
- **Excel export:** stock, purchase requests (items and GRNs), batch records and reports download as `.xlsx`.
- **Sharing:** the account menu has *Share StockOps*, and Team can share a new person's sign-in details through the device share sheet (or the clipboard). Shared links show a preview card (`app/**/opengraph-image.tsx`, `lib/share-card.tsx`).
- **Several people at once:** the app saves each tap immediately and shows the change before the server confirms. It refreshes when reopened and every minute, so everyone sees the same stock.

## Code map

| Path | What's there |
| --- | --- |
| `db/schema.ts` | Tables: organizations, custom roles, users, sessions, production houses and their members, ingredients, products, recipe lines, forecasts, production runs and batches (with materials used), purchase requests, lines and receipts, stock movements. Every business table has `organization_id` |
| `drizzle/` | SQL migrations (generate new ones with `npm run db:generate` after changing the schema) |
| `db/index.ts`, `db/seed.ts` | Database connection (Postgres or PGlite), auto-migrate, sample data and the demo organization |
| `server/services.ts` | Every business rule and permission check |
| `server/session.ts`, `server/password.ts` | Sessions (httpOnly cookie, hashed token stored in the database) and scrypt password hashing |
| `app/actions.ts` | Server Actions: input validation (zod), session check, then the service |
| `app/api/snapshot`, `app/api/session`, `app/api/org-logo` | Read endpoints for the app |
| `proxy.ts` | Sends signed-out visitors to sign-in |
| `lib/mrp.ts`, `lib/projection.ts`, `lib/production.ts` | Stock math, ordering from a projection, recipe scaling |
| `lib/roles.ts` | Permissions, built-in roles and what each house's request access changes |
| `lib/requests.ts`, `lib/export.ts`, `lib/importer.ts` | Purchase request status and summary, Excel export and import |
| `lib/store.ts` | The app's copy of the data: instant updates, then reconciled with the server |
| `app/(app)`, `app/(auth)`, `components/` | Screens |
| `tests/` | Tests for the MRP math, permissions and every service, run against a real in-memory Postgres |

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
