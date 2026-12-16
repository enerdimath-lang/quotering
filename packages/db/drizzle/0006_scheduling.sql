-- Needed to compare a technician and a time span in one exclusion constraint.
CREATE EXTENSION IF NOT EXISTS btree_gist;--> statement-breakpoint
CREATE TABLE "appointments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"lead_id" uuid,
	"service_id" uuid,
	"technician_membership_id" uuid,
	"status" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"time_zone" text NOT NULL,
	"address" text,
	"postal_code" text,
	"notes" text,
	"is_emergency" boolean DEFAULT false NOT NULL,
	"policy_reasons" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"reminders_consent" boolean DEFAULT false NOT NULL,
	"sync_status" text DEFAULT 'not_needed' NOT NULL,
	"external_event_id" text,
	"sync_attempts" integer DEFAULT 0 NOT NULL,
	"cancel_reason" text,
	"idempotency_key" text,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "appointments_tenant_id_unique" UNIQUE("tenant_id","id"),
	CONSTRAINT "appointments_status_valid" CHECK ("appointments"."status" in ('pending_approval', 'scheduled', 'completed', 'cancelled', 'no_show')),
	CONSTRAINT "appointments_sync_valid" CHECK ("appointments"."sync_status" in ('not_needed', 'pending', 'synced', 'failed')),
	CONSTRAINT "appointments_span_valid" CHECK ("appointments"."ends_at" > "appointments"."starts_at"),
	CONSTRAINT "appointments_technician_present" CHECK ("appointments"."status" in ('pending_approval', 'cancelled') or "appointments"."technician_membership_id" is not null),
	CONSTRAINT "appointments_cancel_has_reason" CHECK ("appointments"."status" <> 'cancelled' or "appointments"."cancel_reason" is not null)
);
--> statement-breakpoint
ALTER TABLE "appointments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "calendar_connections" (
	"tenant_id" uuid PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"status" text NOT NULL,
	"account" text,
	"calendar_id" text,
	"encrypted_refresh_token" text,
	"state_hash" text,
	"state_expires_at" timestamp with time zone,
	"connected_by_user_id" uuid,
	"connected_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "calendar_connections_provider_valid" CHECK ("calendar_connections"."provider" in ('google')),
	CONSTRAINT "calendar_connections_status_valid" CHECK ("calendar_connections"."status" in ('connecting', 'connected')),
	CONSTRAINT "calendar_connections_connected_has_token" CHECK ("calendar_connections"."status" <> 'connected' or "calendar_connections"."encrypted_refresh_token" is not null)
);
--> statement-breakpoint
ALTER TABLE "calendar_connections" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "business_profiles" ADD COLUMN "scheduling_settings" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_contact_fk" FOREIGN KEY ("tenant_id","contact_id") REFERENCES "public"."contacts"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_lead_fk" FOREIGN KEY ("tenant_id","lead_id") REFERENCES "public"."leads"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_service_fk" FOREIGN KEY ("tenant_id","service_id") REFERENCES "public"."services"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_technician_fk" FOREIGN KEY ("tenant_id","technician_membership_id") REFERENCES "public"."memberships"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_connections" ADD CONSTRAINT "calendar_connections_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_connections" ADD CONSTRAINT "calendar_connections_connected_by_user_id_users_id_fk" FOREIGN KEY ("connected_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "appointments_idempotency_unique" ON "appointments" USING btree ("tenant_id","idempotency_key") WHERE "appointments"."idempotency_key" is not null;--> statement-breakpoint
CREATE INDEX "appointments_calendar_idx" ON "appointments" USING btree ("tenant_id","starts_at");--> statement-breakpoint
CREATE INDEX "appointments_technician_idx" ON "appointments" USING btree ("tenant_id","technician_membership_id","starts_at");--> statement-breakpoint
CREATE INDEX "appointments_sync_idx" ON "appointments" USING btree ("sync_status") WHERE "appointments"."sync_status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "calendar_connections_state_unique" ON "calendar_connections" USING btree ("state_hash") WHERE "calendar_connections"."state_hash" is not null;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "appointments" AS PERMISSIVE FOR ALL TO "quotering_app" USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "calendar_connections" AS PERMISSIVE FOR ALL TO "quotering_app" USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
-- One technician cannot be in two places: scheduled visits of the same technician may not overlap.
-- Written by hand; the schema tool has no syntax for exclusion constraints.
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_no_double_booking"
  EXCLUDE USING gist (
    "tenant_id" WITH =,
    "technician_membership_id" WITH =,
    tstzrange("starts_at", "ends_at", '[)') WITH &&
  ) WHERE ("status" = 'scheduled');
