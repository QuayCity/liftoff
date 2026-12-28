-- Create "order_total" function
CREATE FUNCTION "sales"."order_total" ("customer" bigint) RETURNS numeric LANGUAGE sql STABLE AS $$
    SELECT coalesce(sum(total), 0) FROM sales.orders WHERE customer_id = customer;
$$;
-- Create "customer_totals" view
CREATE VIEW "sales"."customer_totals" ("id", "name", "total") AS SELECT id, name, sales.order_total(id) FROM public.customers;
