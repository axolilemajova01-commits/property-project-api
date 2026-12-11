ALTER TABLE "bookings" ADD COLUMN "guest_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "start_date" date NOT NULL;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "end_date" date NOT NULL;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "rate_cents" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "request_events" ADD COLUMN "kind" text NOT NULL;--> statement-breakpoint
ALTER TABLE "request_events" ADD COLUMN "property_id" uuid;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_guest_id_users_id_fk" FOREIGN KEY ("guest_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_events" ADD CONSTRAINT "request_events_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE no action ON UPDATE no action;