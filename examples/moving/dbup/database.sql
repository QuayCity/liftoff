CREATE TABLE [dbo].[Customer]
(
    [CustomerId] int IDENTITY(1, 1) NOT NULL CONSTRAINT [PK_Customer] PRIMARY KEY,
    [Name] nvarchar(200) NOT NULL,
    [Email] nvarchar(320) NOT NULL CONSTRAINT [UQ_Customer_Email] UNIQUE,
    [CreatedOn] datetime2(3) NOT NULL CONSTRAINT [DF_Customer_CreatedOn] DEFAULT (sysutcdatetime())
);
GO
GO
CREATE SCHEMA [sales];
GO
CREATE TABLE [sales].[Order]
(
    [OrderId] bigint IDENTITY(1, 1) NOT NULL CONSTRAINT [PK_Order] PRIMARY KEY,
    [CustomerId] int NOT NULL CONSTRAINT [FK_Order_Customer] REFERENCES [dbo].[Customer] ([CustomerId]),
    [Total] money NOT NULL CONSTRAINT [CK_Order_Total] CHECK ([Total] >= 0)
);
GO
CREATE INDEX [IX_Order_Customer] ON [sales].[Order] ([CustomerId]) INCLUDE ([Total]);
GO
CREATE PROCEDURE [sales].[AddOrder] @CustomerId int, @Total money
AS
BEGIN
    SET NOCOUNT ON;
    INSERT INTO [sales].[Order] ([CustomerId], [Total]) VALUES (@CustomerId, @Total);
END
GO
GO
CREATE TABLE [dbo].[Setting] ([Name] nvarchar(50) NOT NULL CONSTRAINT [PK_Setting] PRIMARY KEY, [Value] nvarchar(200) NOT NULL);
GO
INSERT INTO [dbo].[Setting] ([Name], [Value]) VALUES (N'owner', N'WebShop');
GO
CREATE VIEW [sales].[CustomerTotals]
AS
SELECT c.[CustomerId], c.[Name], SUM(o.[Total]) AS [Total]
FROM [dbo].[Customer] c JOIN [sales].[Order] o ON o.[CustomerId] = c.[CustomerId]
GROUP BY c.[CustomerId], c.[Name];
GO
GO
CREATE TABLE [dbo].[SchemaVersions] (
    [Id] int IDENTITY(1,1) NOT NULL,
    [ScriptName] nvarchar(255) NOT NULL,
    [Applied] datetime NOT NULL
);
GO
ALTER TABLE [dbo].[SchemaVersions] ADD CONSTRAINT [PK_SchemaVersions_Id] PRIMARY KEY CLUSTERED ([Id] ASC);
GO
SET IDENTITY_INSERT [dbo].[SchemaVersions] ON;
INSERT INTO [dbo].[SchemaVersions] ([Id], [ScriptName], [Applied]) VALUES (N'1', N'WebShop.Database.Scripts.0001 - Customers.sql', N'2026-12-28 11:53:39.840');
INSERT INTO [dbo].[SchemaVersions] ([Id], [ScriptName], [Applied]) VALUES (N'2', N'WebShop.Database.Scripts.0002 - Sales.sql', N'2026-12-28 11:53:39.867');
INSERT INTO [dbo].[SchemaVersions] ([Id], [ScriptName], [Applied]) VALUES (N'3', N'WebShop.Database.Scripts.Later.0003 - Settings.sql', N'2026-12-28 11:53:39.873');
SET IDENTITY_INSERT [dbo].[SchemaVersions] OFF;
GO
