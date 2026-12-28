CREATE OR ALTER VIEW [sales].[OpenOrders]
AS
SELECT [OrderId], [CustomerId], [Total] FROM [sales].[Order] WHERE [StatusId] = 1
GO
