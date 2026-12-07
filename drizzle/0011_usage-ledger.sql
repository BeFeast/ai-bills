CREATE TABLE "usage_attempts" (
	"tenant_id" uuid NOT NULL,
	"observed_at" timestamp with time zone,
	"client_key_id" text,
	"provider" text,
	"account_id" text,
	"model" text,
	"transport" text,
	"failed" boolean,
	"token_usage_known" boolean DEFAULT false NOT NULL,
	"input_uncached" bigint,
	"cache_read" bigint,
	"cache_write" bigint,
	"output_total" bigint,
	"attempt_id" text NOT NULL,
	"reconciliation_status" text,
	CONSTRAINT "usage_attempts_tenant_id_attempt_id_pk" PRIMARY KEY("tenant_id","attempt_id"),
	CONSTRAINT "usage_attempts_tokens_check" CHECK ("usage_attempts"."input_uncached" >= 0 AND "usage_attempts"."cache_read" >= 0 AND "usage_attempts"."cache_write" >= 0 AND "usage_attempts"."output_total" >= 0)
);
--> statement-breakpoint
CREATE TABLE "usage_observations" (
	"tenant_id" uuid NOT NULL,
	"observed_at" timestamp with time zone,
	"client_key_id" text,
	"provider" text,
	"account_id" text,
	"model" text,
	"transport" text,
	"failed" boolean,
	"token_usage_known" boolean DEFAULT false NOT NULL,
	"input_uncached" bigint,
	"cache_read" bigint,
	"cache_write" bigint,
	"output_total" bigint,
	"source_id" text NOT NULL,
	"source_event_id" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"partition_id" text,
	"source_offset" bigint,
	"ledger_schema_version" integer,
	"native_kind" text,
	"is_terminal" boolean DEFAULT false NOT NULL,
	"upstream_identity_hash" text,
	"correlation_identity_hash" text,
	"attempt_identity_hash" text,
	"request_identity_hash" text,
	"native_identity_hash" text,
	"fingerprint_hash" text,
	CONSTRAINT "usage_observations_tenant_id_source_id_source_event_id_pk" PRIMARY KEY("tenant_id","source_id","source_event_id"),
	CONSTRAINT "usage_observations_source_key_check" CHECK (length(btrim("usage_observations"."source_id")) > 0 AND length(btrim("usage_observations"."source_event_id")) > 0),
	CONSTRAINT "usage_observations_offset_check" CHECK ("usage_observations"."source_offset" >= 0),
	CONSTRAINT "usage_observations_tokens_check" CHECK ("usage_observations"."input_uncached" >= 0 AND "usage_observations"."cache_read" >= 0 AND "usage_observations"."cache_write" >= 0 AND "usage_observations"."output_total" >= 0)
);
--> statement-breakpoint
CREATE TABLE "usage_source_checkpoints" (
	"tenant_id" uuid NOT NULL,
	"source_id" text NOT NULL,
	"partition_id" text NOT NULL,
	"committed_offset" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "usage_source_checkpoints_tenant_id_source_id_partition_id_pk" PRIMARY KEY("tenant_id","source_id","partition_id"),
	CONSTRAINT "usage_source_checkpoints_offset_check" CHECK ("usage_source_checkpoints"."committed_offset" >= 0)
);
--> statement-breakpoint
ALTER TABLE "usage_attempts" ADD CONSTRAINT "usage_attempts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_observations" ADD CONSTRAINT "usage_observations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_source_checkpoints" ADD CONSTRAINT "usage_source_checkpoints_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "usage_attempts_tenant_time_idx" ON "usage_attempts" USING btree ("tenant_id","observed_at");--> statement-breakpoint
CREATE INDEX "usage_attempts_tenant_key_time_idx" ON "usage_attempts" USING btree ("tenant_id","client_key_id","observed_at");--> statement-breakpoint
CREATE INDEX "usage_attempts_tenant_model_time_idx" ON "usage_attempts" USING btree ("tenant_id","model","observed_at");--> statement-breakpoint
CREATE INDEX "usage_observations_tenant_time_idx" ON "usage_observations" USING btree ("tenant_id","observed_at");--> statement-breakpoint
CREATE INDEX "usage_observations_tenant_key_time_idx" ON "usage_observations" USING btree ("tenant_id","client_key_id","observed_at");--> statement-breakpoint
CREATE INDEX "usage_observations_tenant_model_time_idx" ON "usage_observations" USING btree ("tenant_id","model","observed_at");
--> statement-breakpoint
-- The runtime role can append and read observations. Only the projection and cursor are mutable.
GRANT SELECT, INSERT ON "usage_observations" TO "zecori_app";
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "usage_attempts", "usage_source_checkpoints" TO "zecori_app";
--> statement-breakpoint
ALTER TABLE "usage_observations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "usage_observations" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- withTenant() sets this transaction-local UUID. An unset or reset setting matches no rows.
CREATE POLICY "usage_observations_read" ON "usage_observations" FOR SELECT
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY "usage_observations_append" ON "usage_observations" FOR INSERT
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "usage_attempts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "usage_attempts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "usage_attempts_tenant" ON "usage_attempts" FOR ALL
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "usage_source_checkpoints" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "usage_source_checkpoints" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "usage_source_checkpoints_tenant" ON "usage_source_checkpoints" FOR ALL
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
