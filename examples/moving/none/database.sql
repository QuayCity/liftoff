-- A SQLite database that was made by hand: there is no project, only the database.
CREATE TABLE customers (
    id integer PRIMARY KEY AUTOINCREMENT,
    name text NOT NULL,
    email text NOT NULL UNIQUE COLLATE NOCASE,
    created_at text NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE orders (
    id integer PRIMARY KEY,
    customer_id integer NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
    status text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'paid', 'sent')),
    total numeric NOT NULL,
    vat numeric GENERATED ALWAYS AS (total * 0.21) STORED
);
CREATE INDEX orders_open ON orders (customer_id) WHERE status = 'new';
CREATE VIEW customer_totals AS
SELECT c.id, c.name, sum(o.total) AS total FROM customers c JOIN orders o ON o.customer_id = c.id GROUP BY c.id, c.name;
CREATE TRIGGER orders_not_free BEFORE INSERT ON orders WHEN NEW.total = 0
BEGIN
    SELECT raise(ABORT, 'an order cannot be free');
END;
INSERT INTO customers (name, email) VALUES ('Zoë', 'zoe@example.com');
