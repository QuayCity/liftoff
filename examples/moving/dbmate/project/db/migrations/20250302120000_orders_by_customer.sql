-- migrate:up transaction:false
CREATE INDEX CONCURRENTLY orders_by_customer ON sales.orders (customer_id);

-- migrate:down transaction:false
DROP INDEX CONCURRENTLY sales.orders_by_customer;
