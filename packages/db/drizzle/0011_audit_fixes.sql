ALTER TABLE "users" ADD COLUMN "mfa_failures" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "mfa_locked_until" timestamp with time zone;
--> statement-breakpoint
-- The plan guard also covers a business's status: only the platform suspends or reactivates.
CREATE OR REPLACE FUNCTION "tenants_plan_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.plan IS DISTINCT FROM OLD.plan
      OR NEW.feature_overrides IS DISTINCT FROM OLD.feature_overrides
      OR NEW.status IS DISTINCT FROM OLD.status
      OR NEW.suspended_reason IS DISTINCT FROM OLD.suspended_reason)
     AND current_setting('app.platform', true) IS DISTINCT FROM 'on'
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'Only the platform can change a business''s plan or status' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$$;