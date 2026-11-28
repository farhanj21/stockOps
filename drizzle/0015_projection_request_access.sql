ALTER TABLE "production_house_members" ADD COLUMN "request_access" text;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "projection_kg" numeric(14, 3) DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "production_house_members" ADD CONSTRAINT "house_member_request_access" CHECK ("production_house_members"."request_access" in ('view', 'generate'));--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_projection_non_negative" CHECK ("products"."projection_kg" >= 0);