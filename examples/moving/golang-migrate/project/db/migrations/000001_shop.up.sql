CREATE TABLE customers (
    id bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
    name varchar(200) NOT NULL,
    email varchar(320) NOT NULL,
    settings json NULL,
    created_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    UNIQUE KEY customers_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='who buys';

CREATE TABLE orders (
    id bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
    customer_id bigint unsigned NOT NULL,
    status enum('new','paid','sent') NOT NULL DEFAULT 'new',
    total decimal(12,2) NOT NULL,
    vat decimal(12,2) GENERATED ALWAYS AS (total * 0.21) STORED,
    KEY orders_customer (customer_id, status),
    CONSTRAINT orders_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
    CONSTRAINT total_positive CHECK (total >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
