CREATE TYPE order_status AS ENUM ('new', 'paid', 'sent');
CREATE DOMAIN email AS text CHECK (VALUE ~ '@');

CREATE TABLE customers (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name text NOT NULL,
    email email NOT NULL UNIQUE,
    settings jsonb NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE orders (
    id bigserial PRIMARY KEY,
    customer_id bigint NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
    status order_status NOT NULL DEFAULT 'new',
    currency char(3) NOT NULL DEFAULT '${currency}',
    total numeric(12, 2) NOT NULL CONSTRAINT total_positive CHECK (total >= 0)
);
CREATE INDEX orders_open ON orders (customer_id) WHERE status = 'new';
