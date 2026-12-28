CREATE SCHEMA reports;
CREATE MATERIALIZED VIEW reports.totals AS
SELECT customer_id, sum(total) AS total FROM shop.orders GROUP BY customer_id;
CREATE UNIQUE INDEX totals_customer ON reports.totals (customer_id);
