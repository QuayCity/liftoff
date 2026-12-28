-- migrate:up
CREATE SCHEMA sales;
CREATE TABLE sales.orders (
    id bigserial PRIMARY KEY,
    customer_id bigint NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
    total numeric(12, 2) NOT NULL CONSTRAINT total_positive CHECK (total >= 0)
);

CREATE FUNCTION sales.no_free_orders() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.total = 0 THEN
        RAISE EXCEPTION 'an order of customer % is free', NEW.customer_id;
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER no_free_orders BEFORE INSERT ON sales.orders FOR EACH ROW EXECUTE FUNCTION sales.no_free_orders();

-- migrate:down
DROP SCHEMA sales CASCADE;
