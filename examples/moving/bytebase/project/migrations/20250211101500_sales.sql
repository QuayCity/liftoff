CREATE SCHEMA sales;
CREATE TABLE sales.orders (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    customer_id bigint NOT NULL REFERENCES customers (id),
    total numeric(12, 2) NOT NULL CHECK (total >= 0)
);
CREATE VIEW sales.customer_totals AS
SELECT c.id, c.name, sum(o.total) AS total FROM customers c JOIN sales.orders o ON o.customer_id = c.id GROUP BY c.id, c.name;
