--liquibase formatted sql

--changeset sam:customers
CREATE TABLE customers (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name text NOT NULL,
    email text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now()
);
--rollback DROP TABLE customers;

--changeset sam:sales-schema
CREATE SCHEMA sales;
--rollback DROP SCHEMA sales;

--changeset kim:orders
CREATE TYPE sales.order_status AS ENUM ('new', 'paid', 'sent');
CREATE TABLE sales.orders (
    id bigserial PRIMARY KEY,
    customer_id bigint NOT NULL REFERENCES customers (id),
    status sales.order_status NOT NULL DEFAULT 'new',
    total numeric(12, 2) NOT NULL CHECK (total >= 0)
);
CREATE INDEX orders_open ON sales.orders (customer_id) WHERE status = 'new';
--rollback DROP TABLE sales.orders;
--rollback DROP TYPE sales.order_status;

--changeset kim:order-total splitStatements:false
CREATE FUNCTION sales.order_total(customer bigint) RETURNS numeric LANGUAGE plpgsql STABLE AS $$
DECLARE
    result numeric;
BEGIN
    SELECT coalesce(sum(total), 0) INTO result FROM sales.orders WHERE customer_id = customer;
    RETURN result;
END;
$$;
--rollback DROP FUNCTION sales.order_total(bigint);
