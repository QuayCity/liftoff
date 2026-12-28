ALTER VIEW [sales].[CustomerTotals]
AS
SELECT c.[CustomerId], c.[Name], [sales].[OrderTotal](c.[CustomerId]) AS [Total]
FROM [dbo].[Customer] c
GO
ALTER TABLE [dbo].[Customer] DROP COLUMN [Phone]
GO
