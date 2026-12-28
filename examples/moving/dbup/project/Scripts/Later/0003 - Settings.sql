CREATE TABLE [dbo].[Setting] ([Name] nvarchar(50) NOT NULL CONSTRAINT [PK_Setting] PRIMARY KEY, [Value] nvarchar(200) NOT NULL);
GO
INSERT INTO [dbo].[Setting] ([Name], [Value]) VALUES (N'owner', N'$Owner$');
GO
CREATE VIEW [sales].[CustomerTotals]
AS
SELECT c.[CustomerId], c.[Name], SUM(o.[Total]) AS [Total]
FROM [dbo].[Customer] c JOIN [sales].[Order] o ON o.[CustomerId] = c.[CustomerId]
GROUP BY c.[CustomerId], c.[Name];
GO
