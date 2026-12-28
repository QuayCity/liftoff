CREATE FUNCTION order_total(customer bigint unsigned) RETURNS decimal(12,2) READS SQL DATA
RETURN (SELECT coalesce(sum(total), 0) FROM orders WHERE customer_id = customer);
