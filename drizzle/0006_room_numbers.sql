CREATE TABLE "room_units" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"property_id" uuid NOT NULL,
	"room_type_id" uuid NOT NULL,
	"number" text NOT NULL,
	"removed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "room_units" ADD CONSTRAINT "room_units_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_units" ADD CONSTRAINT "room_units_room_type_id_room_types_id_fk" FOREIGN KEY ("room_type_id") REFERENCES "public"."room_types"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "room_units_room_type_idx" ON "room_units" USING btree ("room_type_id");--> statement-breakpoint
CREATE UNIQUE INDEX "room_units_number_idx" ON "room_units" USING btree ("property_id",lower("number")) WHERE "room_units"."removed_at" is null;--> statement-breakpoint
-- Existing rooms are numbered 1, 2, 3 and so on across each property. Providers can change them.
INSERT INTO "room_units" ("property_id", "room_type_id", "number")
SELECT rt."property_id", rt."id", row_number() OVER (PARTITION BY rt."property_id" ORDER BY rt."name", rt."id", n)::text
FROM "room_types" rt CROSS JOIN LATERAL generate_series(1, rt."count") n;--> statement-breakpoint
ALTER TABLE "request_events" ADD COLUMN "detail" text;--> statement-breakpoint
DROP INDEX "room_holds_room_night_idx";--> statement-breakpoint
ALTER TABLE "room_holds" DROP CONSTRAINT "room_holds_request_ref_room_type_id_night_pk";--> statement-breakpoint
ALTER TABLE "room_holds" ADD COLUMN "room_unit_id" uuid;--> statement-breakpoint
-- Existing holds and bookings get rooms that are free for their whole stay. Going by check-in date,
-- there is always one, as long as the property wasn't overbooked.
DO $$
DECLARE stay record; unit uuid;
BEGIN
	FOR stay IN
		SELECT "request_ref", "property_id", "room_type_id", min("night") AS first_night, max("rooms") AS rooms
		FROM "room_holds" GROUP BY 1, 2, 3 ORDER BY first_night, "request_ref"
	LOOP
		FOR i IN 1..stay.rooms LOOP
			SELECT u."id" INTO unit FROM "room_units" u
			WHERE u."room_type_id" = stay."room_type_id" AND NOT EXISTS (
				SELECT 1 FROM "room_holds" taken JOIN "room_holds" wanted ON wanted."night" = taken."night"
				WHERE taken."room_unit_id" = u."id" AND wanted."room_unit_id" IS NULL
					AND wanted."request_ref" = stay."request_ref" AND wanted."room_type_id" = stay."room_type_id"
			)
			ORDER BY u."number"::int LIMIT 1;
			IF unit IS NULL THEN RAISE EXCEPTION 'No room left for request %', stay."request_ref"; END IF;
			INSERT INTO "room_holds" ("request_ref", "property_id", "room_type_id", "night", "rooms", "room_unit_id")
			SELECT "request_ref", "property_id", "room_type_id", "night", 1, unit FROM "room_holds"
			WHERE "request_ref" = stay."request_ref" AND "room_type_id" = stay."room_type_id" AND "room_unit_id" IS NULL;
		END LOOP;
	END LOOP;
	DELETE FROM "room_holds" WHERE "room_unit_id" IS NULL;
END $$;--> statement-breakpoint
ALTER TABLE "room_holds" ALTER COLUMN "room_unit_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "room_holds" ADD CONSTRAINT "room_holds_room_unit_id_night_pk" PRIMARY KEY("room_unit_id","night");--> statement-breakpoint
ALTER TABLE "room_holds" ADD CONSTRAINT "room_holds_room_unit_id_room_units_id_fk" FOREIGN KEY ("room_unit_id") REFERENCES "public"."room_units"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "room_holds_request_idx" ON "room_holds" USING btree ("request_ref");--> statement-breakpoint
ALTER TABLE "calendar_blocks" DROP CONSTRAINT "calendar_blocks_room_type_id_date_pk";--> statement-breakpoint
ALTER TABLE "calendar_blocks" ADD COLUMN "room_unit_id" uuid;--> statement-breakpoint
-- A closed night closed every room of the type, except where a guest was already booked in.
INSERT INTO "calendar_blocks" ("room_type_id", "date", "room_unit_id")
SELECT b."room_type_id", b."date", u."id"
FROM "calendar_blocks" b JOIN "room_units" u ON u."room_type_id" = b."room_type_id"
WHERE NOT EXISTS (SELECT 1 FROM "room_holds" h WHERE h."room_unit_id" = u."id" AND h."night" = b."date");--> statement-breakpoint
DELETE FROM "calendar_blocks" WHERE "room_unit_id" IS NULL;--> statement-breakpoint
ALTER TABLE "calendar_blocks" ALTER COLUMN "room_unit_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "calendar_blocks" ADD CONSTRAINT "calendar_blocks_room_unit_id_date_pk" PRIMARY KEY("room_unit_id","date");--> statement-breakpoint
ALTER TABLE "calendar_blocks" ADD CONSTRAINT "calendar_blocks_room_unit_id_room_units_id_fk" FOREIGN KEY ("room_unit_id") REFERENCES "public"."room_units"("id") ON DELETE cascade ON UPDATE no action;
