ALTER TABLE "quotes" ADD COLUMN "currency" text;--> statement-breakpoint
-- As in 0012: row-level security is lifted for the owner while existing rows are filled in, and the
-- guard that runs after migrations forces it again.
ALTER TABLE "quotes" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payments" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "business_profiles" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- What a customer was asked to pay in is the best record of a quote's currency.
UPDATE "quotes" q SET "currency" = coalesce(
  (SELECT p.currency FROM "payments" p WHERE p.tenant_id = q.tenant_id AND p.quote_id = q.id ORDER BY p.created_at DESC LIMIT 1),
  (SELECT b.currency FROM "business_profiles" b WHERE b.tenant_id = q.tenant_id)
);
