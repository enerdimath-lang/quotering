ALTER TABLE "holidays" DROP CONSTRAINT "holidays_hours_valid";--> statement-breakpoint
-- The earlier check accepted a holiday with only one of its two times, because a comparison
-- with a missing value is unknown. Such a row has no usable hours: treat it as closed all day.
UPDATE "holidays" SET "opens_minute" = NULL, "closes_minute" = NULL WHERE ("opens_minute" IS NULL) <> ("closes_minute" IS NULL);--> statement-breakpoint
ALTER TABLE "holidays" ADD CONSTRAINT "holidays_hours_valid" CHECK (("holidays"."opens_minute" is null and "holidays"."closes_minute" is null)
        or ("holidays"."opens_minute" is not null and "holidays"."closes_minute" is not null
          and "holidays"."opens_minute" >= 0 and "holidays"."closes_minute" <= 1440 and "holidays"."opens_minute" < "holidays"."closes_minute"));