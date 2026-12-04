CREATE TABLE "renewal_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"subscription_id" text NOT NULL,
	"period" text NOT NULL,
	"kind" text NOT NULL,
	"choice" text,
	"source" text NOT NULL,
	"actor" text DEFAULT '' NOT NULL,
	"nonce" text,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "renewal_events_kind_check" CHECK ("renewal_events"."kind" IN ('card_sent', 'card_delivered', 'reminder_sent', 'reminder_delivered', 'decision', 'acknowledged', 'execution')),
	CONSTRAINT "renewal_events_choice_check" CHECK ("renewal_events"."choice" IS NULL OR "renewal_events"."choice" IN ('keep', 'downgrade', 'cancel', 'move')),
	CONSTRAINT "renewal_events_decision_choice_check" CHECK ("renewal_events"."kind" <> 'decision' OR "renewal_events"."choice" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "renewal_events" ADD CONSTRAINT "renewal_events_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "renewal_events_tenant_subscription_idx" ON "renewal_events" USING btree ("tenant_id","subscription_id","period");--> statement-breakpoint
CREATE UNIQUE INDEX "renewal_events_nonce_idx" ON "renewal_events" USING btree ("tenant_id","nonce") WHERE "renewal_events"."nonce" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "renewal_events_once_idx" ON "renewal_events" USING btree ("tenant_id","subscription_id","period","kind",coalesce("detail"->>'anchor', '')) WHERE "renewal_events"."kind" IN ('card_sent', 'card_delivered', 'reminder_sent', 'reminder_delivered');
--> statement-breakpoint
-- Append-only: the app role may read and insert, never update or delete.
GRANT SELECT, INSERT ON "renewal_events" TO "zecori_app";
--> statement-breakpoint
ALTER TABLE "renewal_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "renewal_events" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "renewal_events_tenant" ON "renewal_events" FOR ALL USING (tenant_id::text = current_setting('app.tenant_id', true)) WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));
