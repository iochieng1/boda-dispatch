ALTER TABLE "refresh_tokens" ALTER COLUMN "dispatcher_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "assigned_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "accepted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "declined_by_rider_id" uuid;--> statement-breakpoint
ALTER TABLE "refresh_tokens" ADD COLUMN "rider_id" uuid;--> statement-breakpoint
-- Jobs assigned before this migration: count them as assigned and accepted
-- at their last change, so they aren't all flagged as overdue at once.
UPDATE "jobs" SET "assigned_at" = "updated_at", "accepted_at" = "updated_at" WHERE "assigned_rider_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_declined_by_rider_id_riders_id_fk" FOREIGN KEY ("declined_by_rider_id") REFERENCES "public"."riders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_rider_id_riders_id_fk" FOREIGN KEY ("rider_id") REFERENCES "public"."riders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "refresh_tokens_rider_idx" ON "refresh_tokens" USING btree ("rider_id") WHERE "refresh_tokens"."rider_id" is not null;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_no_rider_when_created" CHECK ("jobs"."status" <> 'CREATED' or "jobs"."assigned_rider_id" is null);--> statement-breakpoint
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_one_owner" CHECK (num_nonnulls("refresh_tokens"."dispatcher_id", "refresh_tokens"."rider_id") = 1);