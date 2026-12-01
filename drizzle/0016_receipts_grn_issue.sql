CREATE TABLE "po_receipts" (
	"id" text PRIMARY KEY NOT NULL,
	"po_id" text NOT NULL,
	"ingredient_id" text NOT NULL,
	"qty" numeric(14, 3) NOT NULL,
	"grn_no" text,
	"received_on" date,
	"received_by" text,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "po_receipts_qty_positive" CHECK ("po_receipts"."qty" > 0)
);
--> statement-breakpoint
ALTER TABLE "purchase_orders" ALTER COLUMN "code" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "custom_roles" ADD COLUMN "can_issue" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "po_lines" ADD COLUMN "done" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "po_lines" ADD COLUMN "force_closed_on" date;--> statement-breakpoint
ALTER TABLE "po_lines" ADD COLUMN "force_closed_by" text;--> statement-breakpoint
ALTER TABLE "po_lines" ADD COLUMN "force_close_note" text;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD COLUMN "issued_by" text;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD COLUMN "issued_on" date;--> statement-breakpoint
ALTER TABLE "po_receipts" ADD CONSTRAINT "po_receipts_received_by_users_id_fk" FOREIGN KEY ("received_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "po_receipts" ADD CONSTRAINT "po_receipts_line_fk" FOREIGN KEY ("po_id","ingredient_id") REFERENCES "public"."po_lines"("po_id","ingredient_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "po_receipts_line_idx" ON "po_receipts" USING btree ("po_id","ingredient_id");--> statement-breakpoint
ALTER TABLE "po_lines" ADD CONSTRAINT "po_lines_force_closed_by_users_id_fk" FOREIGN KEY ("force_closed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_issued_by_users_id_fk" FOREIGN KEY ("issued_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- Until now an item was finished by its one receipt, and its full quantity came off pipeline then: it stays
-- finished. What it received becomes its first delivery (GRN numbers weren't asked for yet).
UPDATE "po_lines" SET "done" = true WHERE "received_qty" IS NOT NULL;--> statement-breakpoint
INSERT INTO "po_receipts" ("id", "po_id", "ingredient_id", "qty", "received_on", "received_by", "note")
SELECT 'rcp_' || md5("po_id" || '|' || "ingredient_id"), "po_id", "ingredient_id", "received_qty", "received_on", "received_by", "receive_note"
FROM "po_lines" WHERE "received_qty" > 0;--> statement-breakpoint
-- Every existing request already has its number.
UPDATE "purchase_orders" SET "issued_by" = "created_by", "issued_on" = "placed_on";
