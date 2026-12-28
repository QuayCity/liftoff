ALTER TABLE [dbo].[Customer] ADD
[Phone] [varchar] (20) NULL
GO
PRINT N'Altering [sales].[CustomerTotals]'
GO
ALTER VIEW [sales].[CustomerTotals]
AS
SELECT c.[CustomerId], c.[Name], c.[Phone], [sales].[OrderTotal](c.[CustomerId]) AS [Total]
FROM [dbo].[Customer] c
GO
