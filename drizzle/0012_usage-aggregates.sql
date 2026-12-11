CREATE TABLE "usage_aggregates" (
	"tenant_id" uuid NOT NULL,
	"grain" text NOT NULL,
	"bucket_start" timestamp with time zone NOT NULL,
	"dimensions" jsonb NOT NULL,
	"requests" bigint NOT NULL,
	"failed" bigint NOT NULL,
	"rate_limited" bigint NOT NULL,
	"token_usage_unknown" bigint NOT NULL,
	"api_unknown" bigint NOT NULL,
	"input_uncached" numeric NOT NULL,
	"cache_read" numeric NOT NULL,
	"cache_write" numeric NOT NULL,
	"output_total" numeric NOT NULL,
	"priced_api_micros" numeric,
	"estimated_api_micros" numeric,
	CONSTRAINT "usage_aggregates_tenant_id_grain_bucket_start_dimensions_pk" PRIMARY KEY("tenant_id","grain","bucket_start","dimensions"),
	CONSTRAINT "usage_aggregates_grain_check" CHECK ("usage_aggregates"."grain" IN ('hour', 'day'))
);
--> statement-breakpoint
CREATE TABLE "usage_observation_evidence" (
	"tenant_id" uuid NOT NULL,
	"source_id" text NOT NULL,
	"source_event_id" text NOT NULL,
	"content_hash" text NOT NULL,
	"token_subtotal_known" boolean NOT NULL,
	"rate_limited" boolean NOT NULL,
	"fingerprint_hash" text,
	"account_present" boolean NOT NULL,
	"auth_type" text,
	"billing_mode" text,
	CONSTRAINT "usage_observation_evidence_tenant_id_source_id_source_event_id_pk" PRIMARY KEY("tenant_id","source_id","source_event_id")
);
--> statement-breakpoint
CREATE TABLE "usage_projection_state" (
	"tenant_id" uuid PRIMARY KEY NOT NULL,
	"price_version" text NOT NULL,
	"timezone" text NOT NULL,
	"refreshed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "usage_attempts" ADD COLUMN "source_id" text;--> statement-breakpoint
ALTER TABLE "usage_attempts" ADD COLUMN "rate_limited" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "usage_attempts" ADD COLUMN "api_equivalent_micros" numeric;--> statement-breakpoint
ALTER TABLE "usage_attempts" ADD COLUMN "estimated_api_micros" numeric;--> statement-breakpoint
ALTER TABLE "usage_attempts" ADD COLUMN "proxy_attribution" jsonb;--> statement-breakpoint
ALTER TABLE "usage_aggregates" ADD CONSTRAINT "usage_aggregates_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_observation_evidence" ADD CONSTRAINT "usage_observation_evidence_event_fk" FOREIGN KEY ("tenant_id","source_id","source_event_id") REFERENCES "public"."usage_observations"("tenant_id","source_id","source_event_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_projection_state" ADD CONSTRAINT "usage_projection_state_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- Replay can add missing evidence to a Stage 2 delivery, but the old facts stay append-only.
GRANT SELECT, INSERT ON "usage_observation_evidence" TO "zecori_app";
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "usage_aggregates", "usage_projection_state" TO "zecori_app";
--> statement-breakpoint
ALTER TABLE "usage_observation_evidence" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "usage_observation_evidence" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "usage_observation_evidence_read" ON "usage_observation_evidence" FOR SELECT
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY "usage_observation_evidence_append" ON "usage_observation_evidence" FOR INSERT
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "usage_aggregates" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "usage_aggregates" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "usage_aggregates_tenant" ON "usage_aggregates" FOR ALL
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "usage_projection_state" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "usage_projection_state" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "usage_projection_state_tenant" ON "usage_projection_state" FOR ALL
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
