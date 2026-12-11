CREATE TABLE "ai_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"status" text NOT NULL,
	"provider" text NOT NULL,
	"model" text,
	"schema_name" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"output" jsonb,
	"reason" text,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"duration_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_runs_tenant_id_unique" UNIQUE("tenant_id","id"),
	CONSTRAINT "ai_runs_status_valid" CHECK ("ai_runs"."status" in ('applied', 'safety_stop', 'invalid_output', 'provider_error', 'discarded'))
);
--> statement-breakpoint
ALTER TABLE "ai_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "ai_tool_calls" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"tool" text NOT NULL,
	"status" text NOT NULL,
	"refused_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_tool_calls_status_valid" CHECK ("ai_tool_calls"."status" in ('ok', 'refused'))
);
--> statement-breakpoint
ALTER TABLE "ai_tool_calls" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "qualification_states" (
	"conversation_id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"status" text DEFAULT 'collecting' NOT NULL,
	"service_id" uuid,
	"intent" text,
	"urgency" text,
	"customer_type" text,
	"sentiment" text,
	"language" text DEFAULT 'en' NOT NULL,
	"postal_code" text,
	"in_service_area" boolean,
	"budget" text,
	"answers" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"confidence" real,
	"misunderstandings" integer DEFAULT 0 NOT NULL,
	"summary" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "qualification_states_status_valid" CHECK ("qualification_states"."status" in ('collecting', 'qualified', 'handed_over')),
	CONSTRAINT "qualification_states_confidence_valid" CHECK ("qualification_states"."confidence" is null or "qualification_states"."confidence" between 0 and 1)
);
--> statement-breakpoint
ALTER TABLE "qualification_states" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "conversations" DROP CONSTRAINT "conversations_channel_valid";--> statement-breakpoint
ALTER TABLE "conversations" ALTER COLUMN "phone_number_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "status" text DEFAULT 'open' NOT NULL;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "ai_mode" text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "needs_review" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "review_reason" text;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "assigned_membership_id" uuid;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "lead_id" uuid;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "unread_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "last_message_preview" text;--> statement-breakpoint
-- Existing messages predate the column: customers wrote the inbound ones, the system the rest.
ALTER TABLE "messages" ADD COLUMN "author" text;--> statement-breakpoint
UPDATE "messages" SET "author" = CASE WHEN "direction" = 'inbound' THEN 'customer' ELSE 'system' END;--> statement-breakpoint
ALTER TABLE "messages" ALTER COLUMN "author" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "author_membership_id" uuid;--> statement-breakpoint
ALTER TABLE "ai_runs" ADD CONSTRAINT "ai_runs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_runs" ADD CONSTRAINT "ai_runs_conversation_fk" FOREIGN KEY ("tenant_id","conversation_id") REFERENCES "public"."conversations"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_runs" ADD CONSTRAINT "ai_runs_message_fk" FOREIGN KEY ("tenant_id","message_id") REFERENCES "public"."messages"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_tool_calls" ADD CONSTRAINT "ai_tool_calls_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_tool_calls" ADD CONSTRAINT "ai_tool_calls_run_fk" FOREIGN KEY ("tenant_id","run_id") REFERENCES "public"."ai_runs"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qualification_states" ADD CONSTRAINT "qualification_states_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qualification_states" ADD CONSTRAINT "qualification_states_conversation_fk" FOREIGN KEY ("tenant_id","conversation_id") REFERENCES "public"."conversations"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qualification_states" ADD CONSTRAINT "qualification_states_service_fk" FOREIGN KEY ("tenant_id","service_id") REFERENCES "public"."services"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_runs_message_unique" ON "ai_runs" USING btree ("tenant_id","message_id");--> statement-breakpoint
CREATE INDEX "ai_runs_conversation_idx" ON "ai_runs" USING btree ("tenant_id","conversation_id","created_at");--> statement-breakpoint
CREATE INDEX "ai_tool_calls_run_idx" ON "ai_tool_calls" USING btree ("tenant_id","run_id");--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_assignee_fk" FOREIGN KEY ("tenant_id","assigned_membership_id") REFERENCES "public"."memberships"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_lead_fk" FOREIGN KEY ("tenant_id","lead_id") REFERENCES "public"."leads"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_author_fk" FOREIGN KEY ("tenant_id","author_membership_id") REFERENCES "public"."memberships"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "conversations_inbox_idx" ON "conversations" USING btree ("tenant_id","status","last_message_at","id");--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_number_matches_channel" CHECK (("conversations"."channel" = 'web_chat') = ("conversations"."phone_number_id" is null));--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_status_valid" CHECK ("conversations"."status" in ('open', 'closed'));--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_ai_mode_valid" CHECK ("conversations"."ai_mode" in ('active', 'paused', 'human'));--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_review_has_reason" CHECK ("conversations"."needs_review" = ("conversations"."review_reason" is not null));--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_unread_valid" CHECK ("conversations"."unread_count" >= 0);--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_channel_valid" CHECK ("conversations"."channel" in ('sms', 'whatsapp', 'web_chat'));--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_author_valid" CHECK ("messages"."author" in ('customer', 'assistant', 'staff', 'system') and ("messages"."author" = 'customer') = ("messages"."direction" = 'inbound'));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "ai_runs" AS PERMISSIVE FOR ALL TO "quotering_app" USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "ai_tool_calls" AS PERMISSIVE FOR ALL TO "quotering_app" USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "qualification_states" AS PERMISSIVE FOR ALL TO "quotering_app" USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);