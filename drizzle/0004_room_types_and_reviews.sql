ALTER TYPE "public"."property_status" ADD VALUE 'info_requested';--> statement-breakpoint
ALTER TYPE "public"."request_status" ADD VALUE 'expired';--> statement-breakpoint
ALTER TABLE "properties" ADD COLUMN "review_note" text;--> statement-breakpoint
DROP INDEX "room_holds_property_night_idx";--> statement-breakpoint
ALTER TABLE "request_candidates" DROP CONSTRAINT "request_candidates_request_ref_property_id_pk";--> statement-breakpoint
ALTER TABLE "room_holds" DROP CONSTRAINT "room_holds_request_ref_property_id_night_pk";--> statement-breakpoint
ALTER TABLE "request_candidates" ADD COLUMN "room_type_id" uuid;--> statement-breakpoint
-- Existing rows get the property's room in the requested category, or its cheapest room.
UPDATE "request_candidates" t SET "room_type_id" = (
	SELECT rt."id" FROM "room_types" rt JOIN "stay_requests" r ON r."ref" = t."request_ref"
	WHERE rt."property_id" = t."property_id"
	ORDER BY (rt."category" = r."category") DESC, rt."base_rate_cents" LIMIT 1
);--> statement-breakpoint
ALTER TABLE "request_candidates" ALTER COLUMN "room_type_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "request_candidates" ADD CONSTRAINT "request_candidates_room_type_id_room_types_id_fk" FOREIGN KEY ("room_type_id") REFERENCES "public"."room_types"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offers" ADD COLUMN "room_type_id" uuid;--> statement-breakpoint
-- Existing rows get the property's room in the requested category, or its cheapest room.
UPDATE "offers" t SET "room_type_id" = (
	SELECT rt."id" FROM "room_types" rt JOIN "stay_requests" r ON r."ref" = t."request_ref"
	WHERE rt."property_id" = t."property_id"
	ORDER BY (rt."category" = r."category") DESC, rt."base_rate_cents" LIMIT 1
);--> statement-breakpoint
ALTER TABLE "offers" ALTER COLUMN "room_type_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "offers" ADD CONSTRAINT "offers_room_type_id_room_types_id_fk" FOREIGN KEY ("room_type_id") REFERENCES "public"."room_types"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_holds" ADD COLUMN "room_type_id" uuid;--> statement-breakpoint
-- Existing rows get the property's room in the requested category, or its cheapest room.
UPDATE "room_holds" t SET "room_type_id" = (
	SELECT rt."id" FROM "room_types" rt JOIN "stay_requests" r ON r."ref" = t."request_ref"
	WHERE rt."property_id" = t."property_id"
	ORDER BY (rt."category" = r."category") DESC, rt."base_rate_cents" LIMIT 1
);--> statement-breakpoint
ALTER TABLE "room_holds" ALTER COLUMN "room_type_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "room_holds" ADD CONSTRAINT "room_holds_room_type_id_room_types_id_fk" FOREIGN KEY ("room_type_id") REFERENCES "public"."room_types"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "room_type_id" uuid;--> statement-breakpoint
-- Existing rows get the property's room in the requested category, or its cheapest room.
UPDATE "bookings" t SET "room_type_id" = (
	SELECT rt."id" FROM "room_types" rt JOIN "stay_requests" r ON r."ref" = t."request_ref"
	WHERE rt."property_id" = t."property_id"
	ORDER BY (rt."category" = r."category") DESC, rt."base_rate_cents" LIMIT 1
);--> statement-breakpoint
ALTER TABLE "bookings" ALTER COLUMN "room_type_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_room_type_id_room_types_id_fk" FOREIGN KEY ("room_type_id") REFERENCES "public"."room_types"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_candidates" ADD CONSTRAINT "request_candidates_request_ref_room_type_id_pk" PRIMARY KEY("request_ref","room_type_id");--> statement-breakpoint
ALTER TABLE "room_holds" ADD CONSTRAINT "room_holds_request_ref_room_type_id_night_pk" PRIMARY KEY("request_ref","room_type_id","night");--> statement-breakpoint
CREATE INDEX "room_holds_room_night_idx" ON "room_holds" USING btree ("room_type_id","night");--> statement-breakpoint
-- Requests accepted before confirmations had a deadline get a day from now.
UPDATE "stay_requests" SET "deadline" = now() + interval '1 day' WHERE "status" = 'accepted' AND "deadline" IS NULL;