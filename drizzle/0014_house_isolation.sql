ALTER TABLE "ingredients" DROP CONSTRAINT "ingredients_org_name";--> statement-breakpoint
ALTER TABLE "production_batches" DROP CONSTRAINT "production_batches_org_no";--> statement-breakpoint
ALTER TABLE "products" DROP CONSTRAINT "products_org_name";--> statement-breakpoint
ALTER TABLE "production_forecasts" DROP CONSTRAINT "production_forecasts_house_id_production_houses_id_fk";
--> statement-breakpoint
ALTER TABLE "production_batches" DROP CONSTRAINT "production_batches_house_id_production_houses_id_fk";
--> statement-breakpoint
ALTER TABLE "custom_roles" ADD COLUMN "can_view_stock" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "custom_roles" ADD COLUMN "can_view_orders" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "custom_roles" ADD COLUMN "can_view_plan" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "ingredients" ADD COLUMN "house_id" text;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "house_id" text;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD COLUMN "house_id" text;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "house_id" text;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD COLUMN "house_id" text;--> statement-breakpoint
ALTER TABLE "production_forecasts" ADD CONSTRAINT "production_forecasts_house_id_production_houses_id_fk" FOREIGN KEY ("house_id") REFERENCES "public"."production_houses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingredients" ADD CONSTRAINT "ingredients_house_id_production_houses_id_fk" FOREIGN KEY ("house_id") REFERENCES "public"."production_houses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "production_batches" ADD CONSTRAINT "production_batches_house_id_production_houses_id_fk" FOREIGN KEY ("house_id") REFERENCES "public"."production_houses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_house_id_production_houses_id_fk" FOREIGN KEY ("house_id") REFERENCES "public"."production_houses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_house_id_production_houses_id_fk" FOREIGN KEY ("house_id") REFERENCES "public"."production_houses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_house_id_production_houses_id_fk" FOREIGN KEY ("house_id") REFERENCES "public"."production_houses"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_house_id_production_houses_id_fk" FOREIGN KEY ("house_id") REFERENCES "public"."production_houses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingredients" ADD CONSTRAINT "ingredients_house_name" UNIQUE NULLS NOT DISTINCT("organization_id","house_id","name");--> statement-breakpoint
ALTER TABLE "production_batches" ADD CONSTRAINT "production_batches_house_no" UNIQUE NULLS NOT DISTINCT("organization_id","house_id","batch_no");--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_house_name" UNIQUE NULLS NOT DISTINCT("organization_id","house_id","name");--> statement-breakpoint
-- Organizations that already had production houses shared one set of materials, stock, recipes and
-- purchase requests between them. From here on every house is independent, so:
--   1. the oldest house of each organization keeps everything that existed (materials with their
--      stock, recipes, purchase requests, stock history, and plans / batches that had no house);
--   2. every other house gets its own copy of the materials (starting with no stock) and of the
--      products and recipes, and its plans and batch records are re-pointed at those copies.
-- Organizations without houses are not touched: they keep working as one plant.
UPDATE "ingredients" AS x SET "house_id" = f."id"
FROM (SELECT DISTINCT ON ("organization_id") "organization_id", "id" FROM "production_houses" ORDER BY "organization_id", "created_at", "id") AS f
WHERE x."organization_id" = f."organization_id" AND x."house_id" IS NULL;--> statement-breakpoint
UPDATE "products" AS x SET "house_id" = f."id"
FROM (SELECT DISTINCT ON ("organization_id") "organization_id", "id" FROM "production_houses" ORDER BY "organization_id", "created_at", "id") AS f
WHERE x."organization_id" = f."organization_id" AND x."house_id" IS NULL;--> statement-breakpoint
UPDATE "purchase_orders" AS x SET "house_id" = f."id"
FROM (SELECT DISTINCT ON ("organization_id") "organization_id", "id" FROM "production_houses" ORDER BY "organization_id", "created_at", "id") AS f
WHERE x."organization_id" = f."organization_id" AND x."house_id" IS NULL;--> statement-breakpoint
UPDATE "stock_movements" AS x SET "house_id" = f."id"
FROM (SELECT DISTINCT ON ("organization_id") "organization_id", "id" FROM "production_houses" ORDER BY "organization_id", "created_at", "id") AS f
WHERE x."organization_id" = f."organization_id" AND x."house_id" IS NULL;--> statement-breakpoint
UPDATE "production_forecasts" AS x SET "house_id" = f."id"
FROM (SELECT DISTINCT ON ("organization_id") "organization_id", "id" FROM "production_houses" ORDER BY "organization_id", "created_at", "id") AS f
WHERE x."organization_id" = f."organization_id" AND x."house_id" IS NULL;--> statement-breakpoint
UPDATE "production_batches" AS x SET "house_id" = f."id"
FROM (SELECT DISTINCT ON ("organization_id") "organization_id", "id" FROM "production_houses" ORDER BY "organization_id", "created_at", "id") AS f
WHERE x."organization_id" = f."organization_id" AND x."house_id" IS NULL;--> statement-breakpoint
INSERT INTO "ingredients" ("id", "organization_id", "house_id", "name", "unit", "kind", "cost", "pack", "pack_name", "par", "in_hand", "pipeline", "position")
SELECT 'ing_' || substr(md5(i."id" || h."id"), 1, 16), i."organization_id", h."id", i."name", i."unit", i."kind", i."cost", i."pack", i."pack_name", i."par", 0, 0, i."position"
FROM "ingredients" AS i
JOIN "production_houses" AS h ON h."organization_id" = i."organization_id" AND h."id" <> i."house_id";--> statement-breakpoint
INSERT INTO "products" ("id", "organization_id", "house_id", "name", "batch_kg", "units_per_batch", "units_per_case", "unit_weight_g", "position")
SELECT 'prd_' || substr(md5(p."id" || h."id"), 1, 16), p."organization_id", h."id", p."name", p."batch_kg", p."units_per_batch", p."units_per_case", p."unit_weight_g", p."position"
FROM "products" AS p
JOIN "production_houses" AS h ON h."organization_id" = p."organization_id" AND h."id" <> p."house_id";--> statement-breakpoint
INSERT INTO "recipe_lines" ("product_id", "ingredient_id", "qty_per_batch", "position")
SELECT 'prd_' || substr(md5(p."id" || h."id"), 1, 16), 'ing_' || substr(md5(l."ingredient_id" || h."id"), 1, 16), l."qty_per_batch", l."position"
FROM "recipe_lines" AS l
JOIN "products" AS p ON p."id" = l."product_id"
JOIN "production_houses" AS h ON h."organization_id" = p."organization_id" AND h."id" <> p."house_id"
JOIN "production_houses" AS own ON own."id" = p."house_id"
WHERE own."id" = (SELECT f."id" FROM "production_houses" AS f WHERE f."organization_id" = p."organization_id" ORDER BY f."created_at", f."id" LIMIT 1);--> statement-breakpoint
UPDATE "production_forecasts" AS x SET "product_id" = 'prd_' || substr(md5(x."product_id" || x."house_id"), 1, 16)
FROM "products" AS p
WHERE p."id" = x."product_id" AND x."house_id" IS NOT NULL AND p."house_id" IS DISTINCT FROM x."house_id";--> statement-breakpoint
UPDATE "production_batch_materials" AS x SET "ingredient_id" = 'ing_' || substr(md5(x."ingredient_id" || b."house_id"), 1, 16)
FROM "production_batches" AS b, "ingredients" AS i
WHERE b."id" = x."batch_id" AND i."id" = x."ingredient_id" AND b."house_id" IS NOT NULL AND i."house_id" IS DISTINCT FROM b."house_id";--> statement-breakpoint
UPDATE "production_batches" AS x SET "product_id" = 'prd_' || substr(md5(x."product_id" || x."house_id"), 1, 16)
FROM "products" AS p
WHERE p."id" = x."product_id" AND x."house_id" IS NOT NULL AND p."house_id" IS DISTINCT FROM x."house_id";
