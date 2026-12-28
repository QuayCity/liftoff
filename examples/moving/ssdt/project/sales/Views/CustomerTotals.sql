CREATE VIEW [sales].[CustomerTotals]
AS
SELECT c.[CustomerId], c.[Name], SUM(o.[Total]) AS [Total]
FROM [dbo].[Customer] c JOIN [sales].[Order] o ON o.[CustomerId] = c.[CustomerId]
GROUP BY c.[CustomerId], c.[Name];
