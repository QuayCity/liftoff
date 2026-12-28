--liquibase formatted sql

--changeset sam:customer-totals runOnChange:true
CREATE OR REPLACE VIEW sales.customer_totals AS
SELECT id, name, sales.order_total(id) AS total FROM customers;
--rollback DROP VIEW sales.customer_totals;

--changeset sam:test-customers context:test
INSERT INTO customers (name, email) VALUES ('Ada', 'ada@example.com'), ('Zoë', 'zoe@example.com');
--rollback DELETE FROM customers;
