ALTER TYPE "public"."movement_reason" ADD VALUE 'batch_deleted';--> statement-breakpoint
CREATE TABLE "production_batch_materials" (
	"batch_id" text NOT NULL,
	"ingredient_id" text NOT NULL,
	"qty" numeric(14, 3) NOT NULL,
	CONSTRAINT "production_batch_materials_batch_id_ingredient_id_pk" PRIMARY KEY("batch_id","ingredient_id")
);
--> statement-breakpoint
CREATE TABLE "production_house_members" (
	"house_id" text NOT NULL,
	"user_id" text NOT NULL,
	CONSTRAINT "production_house_members_house_id_user_id_pk" PRIMARY KEY("house_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "production_houses" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "production_houses_org_name" UNIQUE("organization_id","name")
);
--> statement-breakpoint
ALTER TABLE "production_forecasts" ADD COLUMN "house_id" text;--> statement-breakpoint
ALTER TABLE "production_batches" ADD COLUMN "house_id" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "perm_overrides" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "production_batch_materials" ADD CONSTRAINT "production_batch_materials_batch_id_production_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."production_batches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "production_batch_materials" ADD CONSTRAINT "production_batch_materials_ingredient_id_ingredients_id_fk" FOREIGN KEY ("ingredient_id") REFERENCES "public"."ingredients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "production_house_members" ADD CONSTRAINT "production_house_members_house_id_production_houses_id_fk" FOREIGN KEY ("house_id") REFERENCES "public"."production_houses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "production_house_members" ADD CONSTRAINT "production_house_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "production_houses" ADD CONSTRAINT "production_houses_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "production_forecasts" ADD CONSTRAINT "production_forecasts_house_id_production_houses_id_fk" FOREIGN KEY ("house_id") REFERENCES "public"."production_houses"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "production_batches" ADD CONSTRAINT "production_batches_house_id_production_houses_id_fk" FOREIGN KEY ("house_id") REFERENCES "public"."production_houses"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- Batches logged before this change: rebuild what each took out of in-hand from the stock history,
-- so deleting one of them can put the same quantities back. (A batch whose number was edited
-- after it was logged has no match and returns nothing.)
INSERT INTO "production_batch_materials" ("batch_id", "ingredient_id", "qty")
SELECT b."id", m."ingredient_id", sum(-m."delta")
FROM "stock_movements" AS m
JOIN "production_batches" AS b ON b."organization_id" = m."organization_id" AND b."batch_no" = m."ref"
WHERE m."reason" = 'production_run' AND m."field" = 'in_hand'
GROUP BY b."id", m."ingredient_id"
HAVING sum(-m."delta") > 0;