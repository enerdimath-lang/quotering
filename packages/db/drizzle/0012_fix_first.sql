CREATE TABLE "emergency_alerts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"next_step" integer DEFAULT 0 NOT NULL,
	"acknowledged_at" timestamp with time zone,
	"acknowledged_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "emergency_alerts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "phone_numbers" ADD COLUMN "approved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "announced_starts_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "announcements" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "emergency_alerts" ADD CONSTRAINT "emergency_alerts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emergency_alerts" ADD CONSTRAINT "emergency_alerts_conversation_fk" FOREIGN KEY ("tenant_id","conversation_id") REFERENCES "public"."conversations"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "emergency_alerts_one_open" ON "emergency_alerts" USING btree ("tenant_id","conversation_id") WHERE "emergency_alerts"."acknowledged_at" is null;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "emergency_alerts" AS PERMISSIVE FOR ALL TO "quotering_app" USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER POLICY "tenant_isolation" ON "phone_numbers" TO quotering_app USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid or current_setting('app.platform', true) = 'on') WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid or current_setting('app.platform', true) = 'on');--> statement-breakpoint
-- Row-level security is forced on the owner too, which would hide every row from the updates below
-- when the migration role is not a superuser. The guard that runs after migrations forces it again.
ALTER TABLE "phone_numbers" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "appointments" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "contacts" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "quotes" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payments" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "conversations" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "calls" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "evidence_requests" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "evidence_items" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "review_requests" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- Numbers already in use stay in use.
UPDATE "phone_numbers" SET "approved_at" = now();--> statement-breakpoint
-- Customers of these visits were told their time when it was booked.
UPDATE "appointments" SET "announced_starts_at" = "starts_at", "announcements" = 1
 WHERE "status" = 'scheduled' AND "reminders_consent";--> statement-breakpoint
-- Earlier merges left these rows on the emptied customer. Move them to the one that was kept.
CREATE VIEW "merged_contacts" AS
WITH RECURSIVE chain AS (
  SELECT tenant_id, id AS old_id, merged_into_id AS new_id FROM contacts WHERE merged_into_id IS NOT NULL
  UNION
  SELECT chain.tenant_id, chain.old_id, c.merged_into_id
    FROM chain JOIN contacts c ON c.tenant_id = chain.tenant_id AND c.id = chain.new_id
   WHERE c.merged_into_id IS NOT NULL
)
SELECT chain.* FROM chain
  JOIN contacts c ON c.tenant_id = chain.tenant_id AND c.id = chain.new_id
 WHERE c.merged_into_id IS NULL;--> statement-breakpoint
UPDATE "appointments" t SET contact_id = m.new_id FROM "merged_contacts" m WHERE t.tenant_id = m.tenant_id AND t.contact_id = m.old_id;--> statement-breakpoint
UPDATE "quotes" t SET contact_id = m.new_id FROM "merged_contacts" m WHERE t.tenant_id = m.tenant_id AND t.contact_id = m.old_id;--> statement-breakpoint
UPDATE "payments" t SET contact_id = m.new_id FROM "merged_contacts" m WHERE t.tenant_id = m.tenant_id AND t.contact_id = m.old_id;--> statement-breakpoint
UPDATE "conversations" t SET contact_id = m.new_id FROM "merged_contacts" m WHERE t.tenant_id = m.tenant_id AND t.contact_id = m.old_id;--> statement-breakpoint
UPDATE "calls" t SET contact_id = m.new_id FROM "merged_contacts" m WHERE t.tenant_id = m.tenant_id AND t.contact_id = m.old_id;--> statement-breakpoint
UPDATE "evidence_requests" t SET contact_id = m.new_id FROM "merged_contacts" m WHERE t.tenant_id = m.tenant_id AND t.contact_id = m.old_id;--> statement-breakpoint
UPDATE "evidence_items" t SET contact_id = m.new_id FROM "merged_contacts" m WHERE t.tenant_id = m.tenant_id AND t.contact_id = m.old_id;--> statement-breakpoint
UPDATE "review_requests" t SET contact_id = m.new_id FROM "merged_contacts" m WHERE t.tenant_id = m.tenant_id AND t.contact_id = m.old_id;
--> statement-breakpoint
DROP VIEW "merged_contacts";
