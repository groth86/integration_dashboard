CREATE TABLE "app_settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "account_wms_config" ADD COLUMN "error_list_url" text;--> statement-breakpoint
ALTER TABLE "account_wms_config" ADD COLUMN "list_path" text;--> statement-breakpoint
ALTER TABLE "account_wms_config" ADD COLUMN "reference_field" text;--> statement-breakpoint
ALTER TABLE "account_wms_config" ADD COLUMN "check_interval_minutes" integer;