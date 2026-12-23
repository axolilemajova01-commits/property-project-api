ALTER TABLE "calendar_blocks" DROP CONSTRAINT "calendar_blocks_room_type_id_room_types_id_fk";
--> statement-breakpoint
ALTER TABLE "room_holds" DROP CONSTRAINT "room_holds_room_type_id_room_types_id_fk";
--> statement-breakpoint
ALTER TABLE "calendar_blocks" DROP COLUMN "room_type_id";--> statement-breakpoint
ALTER TABLE "room_holds" DROP COLUMN "room_type_id";--> statement-breakpoint
ALTER TABLE "room_holds" DROP COLUMN "rooms";--> statement-breakpoint
ALTER TABLE "room_types" DROP COLUMN "count";