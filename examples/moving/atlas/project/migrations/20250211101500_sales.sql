-- Add new schema named "sales"
CREATE SCHEMA "sales";
-- Create enum type "order_status"
CREATE TYPE "sales"."order_status" AS ENUM ('new', 'paid', 'sent');
-- Create "orders" table
CREATE TABLE "sales"."orders" ("id" bigint NOT NULL GENERATED ALWAYS AS IDENTITY, "customer_id" bigint NOT NULL, "status" "sales"."order_status" NOT NULL DEFAULT 'new', "total" numeric(12,2) NOT NULL, PRIMARY KEY ("id"), CONSTRAINT "orders_customer" FOREIGN KEY ("customer_id") REFERENCES "public"."customers" ("id") ON UPDATE NO ACTION ON DELETE CASCADE, CONSTRAINT "total_positive" CHECK (total >= (0)::numeric));
