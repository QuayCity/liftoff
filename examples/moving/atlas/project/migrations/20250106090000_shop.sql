-- Create "customers" table
CREATE TABLE "public"."customers" ("id" bigint NOT NULL GENERATED ALWAYS AS IDENTITY, "name" text NOT NULL, "email" text NOT NULL, "created_at" timestamptz NOT NULL DEFAULT now(), PRIMARY KEY ("id"));
-- Create index "customers_email" to table: "customers"
CREATE UNIQUE INDEX "customers_email" ON "public"."customers" ("email");
