SET NUMERIC_ROUNDABORT OFF
GO
SET ANSI_PADDING, ANSI_WARNINGS, CONCAT_NULL_YIELDS_NULL, ARITHABORT, QUOTED_IDENTIFIER, ANSI_NULLS ON
GO
PRINT N'Creating schemas'
GO
IF SCHEMA_ID(N'sales') IS NULL
EXEC sp_executesql N'CREATE SCHEMA [sales]
AUTHORIZATION [dbo]'
GO
PRINT N'Creating types'
GO
IF TYPE_ID(N'[dbo].[EmailAddress]') IS NULL
CREATE TYPE [dbo].[EmailAddress] FROM [nvarchar] (320) NOT NULL
GO
PRINT N'Creating [dbo].[Country]'
GO
IF OBJECT_ID(N'[dbo].[Country]', 'U') IS NULL
CREATE TABLE [dbo].[Country]
(
[Code] [char] (2) NOT NULL,
[Name] [nvarchar] (100) NOT NULL
)
GO
PRINT N'Creating primary key [PK_Country] on [dbo].[Country]'
GO
IF NOT EXISTS (SELECT 1 FROM sys.objects WHERE object_id = OBJECT_ID(N'[dbo].[PK_Country]', 'PK') AND parent_object_id = OBJECT_ID(N'[dbo].[Country]', 'U'))
ALTER TABLE [dbo].[Country] ADD CONSTRAINT [PK_Country] PRIMARY KEY CLUSTERED ([Code])
GO
PRINT N'Creating [dbo].[Customer]'
GO
CREATE TABLE [dbo].[Customer]
(
[CustomerId] [int] NOT NULL IDENTITY(1, 1),
[Name] [nvarchar] (200) NOT NULL,
[Email] [dbo].[EmailAddress] NOT NULL,
[CountryCode] [char] (2) NULL,
[Balance] [decimal] (18, 2) NOT NULL CONSTRAINT [DF_Customer_Balance] DEFAULT ((0)),
[CreatedOn] [datetime2] (3) NOT NULL CONSTRAINT [DF_Customer_CreatedOn] DEFAULT (sysutcdatetime()),
[SearchName] AS (upper([Name])) PERSISTED
)
GO
ALTER TABLE [dbo].[Customer] ADD CONSTRAINT [PK_Customer] PRIMARY KEY CLUSTERED ([CustomerId])
GO
ALTER TABLE [dbo].[Customer] ADD CONSTRAINT [UQ_Customer_Email] UNIQUE NONCLUSTERED ([Email])
GO
ALTER TABLE [dbo].[Customer] ADD CONSTRAINT [CK_Customer_Balance] CHECK (([Balance]>=(0)))
GO
CREATE NONCLUSTERED INDEX [IX_Customer_Country] ON [dbo].[Customer] ([CountryCode]) INCLUDE ([Name]) WHERE ([CountryCode] IS NOT NULL)
GO
CREATE TABLE [sales].[Order Status]
(
[StatusId] [tinyint] NOT NULL CONSTRAINT [PK_Order_Status] PRIMARY KEY,
[Name] [nvarchar] (50) NOT NULL
)
GO
CREATE TABLE [sales].[Order]
(
[OrderId] [bigint] NOT NULL IDENTITY(1000, 1) CONSTRAINT [PK_Order] PRIMARY KEY,
[CustomerId] [int] NOT NULL CONSTRAINT [FK_Order_Customer] FOREIGN KEY REFERENCES [dbo].[Customer] ([CustomerId]),
[StatusId] [tinyint] NOT NULL CONSTRAINT [FK_Order_Status] FOREIGN KEY REFERENCES [sales].[Order Status] ([StatusId]),
[Total] [money] NOT NULL
)
GO
ALTER TABLE [dbo].[Customer] ADD CONSTRAINT [FK_Customer_Country] FOREIGN KEY ([CountryCode]) REFERENCES [dbo].[Country] ([Code])
GO
CREATE SEQUENCE [sales].[InvoiceNumber] AS [bigint] START WITH 1 INCREMENT BY 1
GO
CREATE FUNCTION [sales].[OrderTotal] (@CustomerId int)
RETURNS money
AS
BEGIN
    -- the total of ${owner} is not filled in here on purpose: see V004
    RETURN (SELECT ISNULL(SUM([Total]), 0) FROM [sales].[Order] WHERE [CustomerId] = @CustomerId);
END
GO
CREATE VIEW [sales].[CustomerTotals]
AS
SELECT c.[CustomerId], c.[Name], [sales].[OrderTotal](c.[CustomerId]) AS [Total]
FROM [dbo].[Customer] c
GO
CREATE PROCEDURE [sales].[AddOrder] @CustomerId int, @Total money
AS
BEGIN
    SET NOCOUNT ON;
    INSERT INTO [sales].[Order] ([CustomerId], [StatusId], [Total]) VALUES (@CustomerId, 1, @Total);
    SELECT SCOPE_IDENTITY() AS [OrderId];
END
GO
CREATE TRIGGER [sales].[OrderTotalNotNegative] ON [sales].[Order] AFTER INSERT, UPDATE
AS
IF EXISTS (SELECT 1 FROM inserted WHERE [Total] < 0) THROW 50001, 'an order cannot be negative', 1;
GO
INSERT INTO [dbo].[Country] ([Code], [Name]) VALUES ('NL', N'Nederland'), ('CI', N'Côte d’Ivoire')
INSERT INTO [sales].[Order Status] ([StatusId], [Name]) VALUES (1, N'New'), (2, N'Paid')
GO
