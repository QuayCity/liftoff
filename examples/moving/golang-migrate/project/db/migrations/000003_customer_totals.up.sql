CREATE VIEW customer_totals AS SELECT id, name, order_total(id) AS total FROM customers;
