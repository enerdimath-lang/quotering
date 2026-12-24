CREATE INDEX "timeline_events_lead_idx" ON "timeline_events" USING btree ("tenant_id","lead_id");--> statement-breakpoint
CREATE INDEX "calls_lead_idx" ON "calls" USING btree ("tenant_id","lead_id");--> statement-breakpoint
CREATE INDEX "calls_contact_idx" ON "calls" USING btree ("tenant_id","contact_id");--> statement-breakpoint
CREATE INDEX "conversations_contact_idx" ON "conversations" USING btree ("tenant_id","contact_id");--> statement-breakpoint
CREATE INDEX "conversations_lead_idx" ON "conversations" USING btree ("tenant_id","lead_id");--> statement-breakpoint
CREATE INDEX "messages_tenant_created_idx" ON "messages" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "appointments_contact_idx" ON "appointments" USING btree ("tenant_id","contact_id");--> statement-breakpoint
CREATE INDEX "appointments_lead_idx" ON "appointments" USING btree ("tenant_id","lead_id");--> statement-breakpoint
CREATE INDEX "quotes_contact_idx" ON "quotes" USING btree ("tenant_id","contact_id");--> statement-breakpoint
CREATE INDEX "webhook_deliveries_event_idx" ON "webhook_deliveries" USING btree ("tenant_id","event_id");