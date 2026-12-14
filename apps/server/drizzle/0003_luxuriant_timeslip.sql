CREATE TABLE "assignment_notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_id" uuid NOT NULL,
	"rider_id" uuid NOT NULL,
	"accept_code" text NOT NULL,
	"push_sent_at" timestamp with time zone,
	"push_acknowledged_at" timestamp with time zone,
	"sms_due_at" timestamp with time zone NOT NULL,
	"sms_sent_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assignment_notifications_accept_code_unique" UNIQUE("accept_code")
);
--> statement-breakpoint
CREATE TABLE "rider_push_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"rider_id" uuid NOT NULL,
	"token" text NOT NULL,
	"platform" text DEFAULT 'android' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rider_push_tokens_token_unique" UNIQUE("token")
);
--> statement-breakpoint
ALTER TABLE "assignment_notifications" ADD CONSTRAINT "assignment_notifications_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assignment_notifications" ADD CONSTRAINT "assignment_notifications_rider_id_riders_id_fk" FOREIGN KEY ("rider_id") REFERENCES "public"."riders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rider_push_tokens" ADD CONSTRAINT "rider_push_tokens_rider_id_riders_id_fk" FOREIGN KEY ("rider_id") REFERENCES "public"."riders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "assignment_notifications_job_idx" ON "assignment_notifications" USING btree ("job_id");--> statement-breakpoint
CREATE INDEX "assignment_notifications_due_idx" ON "assignment_notifications" USING btree ("sms_due_at") WHERE "assignment_notifications"."sms_sent_at" is null and "assignment_notifications"."push_acknowledged_at" is null and "assignment_notifications"."cancelled_at" is null;--> statement-breakpoint
CREATE INDEX "rider_push_tokens_rider_idx" ON "rider_push_tokens" USING btree ("rider_id");