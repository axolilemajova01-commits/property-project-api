CREATE TABLE "request_candidates" (
	"request_ref" text NOT NULL,
	"property_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"distance_km" double precision NOT NULL,
	"rate_cents" integer NOT NULL,
	CONSTRAINT "request_candidates_request_ref_property_id_pk" PRIMARY KEY("request_ref","property_id")
);
--> statement-breakpoint
CREATE TABLE "room_holds" (
	"request_ref" text NOT NULL,
	"property_id" uuid NOT NULL,
	"night" date NOT NULL,
	"rooms" integer NOT NULL,
	CONSTRAINT "room_holds_request_ref_property_id_night_pk" PRIMARY KEY("request_ref","property_id","night")
);
--> statement-breakpoint
ALTER TABLE "bookings" DROP CONSTRAINT "bookings_room_type_id_room_types_id_fk";
--> statement-breakpoint
ALTER TABLE "stay_requests" ALTER COLUMN "guest_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "offers" ADD COLUMN "deadline" timestamp with time zone NOT NULL;--> statement-breakpoint
ALTER TABLE "stay_requests" ADD COLUMN "submission_key" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "stay_requests" ADD COLUMN "latitude" double precision NOT NULL;--> statement-breakpoint
ALTER TABLE "stay_requests" ADD COLUMN "longitude" double precision NOT NULL;--> statement-breakpoint
ALTER TABLE "stay_requests" ADD COLUMN "swap_rate_cents" integer;--> statement-breakpoint
ALTER TABLE "stay_requests" ADD COLUMN "accepted_rate_cents" integer;--> statement-breakpoint
ALTER TABLE "stay_requests" ADD COLUMN "guest_name" text;--> statement-breakpoint
ALTER TABLE "request_candidates" ADD CONSTRAINT "request_candidates_request_ref_stay_requests_ref_fk" FOREIGN KEY ("request_ref") REFERENCES "public"."stay_requests"("ref") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_candidates" ADD CONSTRAINT "request_candidates_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_holds" ADD CONSTRAINT "room_holds_request_ref_stay_requests_ref_fk" FOREIGN KEY ("request_ref") REFERENCES "public"."stay_requests"("ref") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_holds" ADD CONSTRAINT "room_holds_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "room_holds_property_night_idx" ON "room_holds" USING btree ("property_id","night");--> statement-breakpoint
CREATE INDEX "offers_pending_deadline_idx" ON "offers" USING btree ("outcome","deadline");--> statement-breakpoint
CREATE INDEX "stay_requests_current_property_idx" ON "stay_requests" USING btree ("current_property_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stay_requests_guest_key_idx" ON "stay_requests" USING btree ("guest_id","submission_key");--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "room_type_id";--> statement-breakpoint
ALTER TABLE "request_events" DROP COLUMN "message";