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
    -- the total of WebShop is not filled in here on purpose: see V004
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
GO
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
GO
IF SCHEMA_ID(N'reports') IS NULL
EXEC sp_executesql N'CREATE SCHEMA [reports]
AUTHORIZATION [dbo]'
GO
CREATE TABLE [reports].[Run]
(
[RunId] [int] NOT NULL IDENTITY(1, 1) CONSTRAINT [PK_Run] PRIMARY KEY,
[StartedOn] [datetime2] NOT NULL
)
GO
GO
CREATE TABLE [reports].[Line]
(
[RunId] [int] NOT NULL CONSTRAINT [FK_Line_Run] FOREIGN KEY REFERENCES [reports].[Run] ([RunId]) ON DELETE CASCADE,
[Number] [int] NOT NULL,
[Text] [nvarchar] (max) NULL,
CONSTRAINT [PK_Line] PRIMARY KEY ([RunId], [Number])
)
GO
GO
CREATE TABLE [dbo].[Setting] ([Name] [nvarchar] (50) NOT NULL CONSTRAINT [PK_Setting] PRIMARY KEY, [Value] [nvarchar] (200) NOT NULL)
GO
INSERT INTO [dbo].[Setting] ([Name], [Value]) VALUES (N'owner', N'WebShop')
GO
GO
CREATE OR ALTER VIEW [sales].[OpenOrders]
AS
SELECT [OrderId], [CustomerId], [Total] FROM [sales].[Order] WHERE [StatusId] = 1
GO
GO
CREATE TABLE [dbo].[flyway_schema_history] (
    [installed_rank] int NOT NULL,
    [version] nvarchar(50) NULL,
    [description] nvarchar(200) NULL,
    [type] nvarchar(20) NOT NULL,
    [script] nvarchar(1000) NOT NULL,
    [checksum] int NULL,
    [installed_by] nvarchar(100) NOT NULL,
    [installed_on] datetime NOT NULL DEFAULT (getdate()),
    [execution_time] int NOT NULL,
    [success] bit NOT NULL
);
GO
ALTER TABLE [dbo].[flyway_schema_history] ADD CONSTRAINT [flyway_schema_history_pk] PRIMARY KEY CLUSTERED ([installed_rank] ASC);
GO
CREATE NONCLUSTERED INDEX [flyway_schema_history_s_idx] ON [dbo].[flyway_schema_history] ([success] ASC);
GO
INSERT INTO [dbo].[flyway_schema_history] ([installed_rank], [version], [description], [type], [script], [checksum], [installed_by], [installed_on], [execution_time], [success]) VALUES (N'1', N'001.20250106090000', N'Baseline', N'SQL_BASELINE', N'B001_20250106090000__Baseline.sql', N'699357413', N'sa', N'2026-12-28 11:53:04.433', N'70', N'1');
INSERT INTO [dbo].[flyway_schema_history] ([installed_rank], [version], [description], [type], [script], [checksum], [installed_by], [installed_on], [execution_time], [success]) VALUES (N'2', N'002.20250211101500', N'101 - Phone number for customers', N'SQL', N'V002_20250211101500__101 - Phone number for customers.sql', N'876323682', N'sa', N'2026-12-28 11:53:04.510', N'10', N'1');
INSERT INTO [dbo].[flyway_schema_history] ([installed_rank], [version], [description], [type], [script], [checksum], [installed_by], [installed_on], [execution_time], [success]) VALUES (N'3', N'003.20250302120000', N'Reports', N'SQL', N'V003_20250302120000__Reports.sql', N'879440494', N'sa', N'2026-12-28 11:53:04.543', N'7', N'1');
INSERT INTO [dbo].[flyway_schema_history] ([installed_rank], [version], [description], [type], [script], [checksum], [installed_by], [installed_on], [execution_time], [success]) VALUES (N'4', N'003.20250305083000', N'Report lines', N'SQL', N'V003_20250305083000__Report lines.sql', N'883877906', N'sa', N'2026-12-28 11:53:04.620', N'4', N'1');
INSERT INTO [dbo].[flyway_schema_history] ([installed_rank], [version], [description], [type], [script], [checksum], [installed_by], [installed_on], [execution_time], [success]) VALUES (N'5', N'004.20250410140000', N'owner setting', N'SQL', N'V004_20250410140000__owner_setting.sql', N'-1849124784', N'sa', N'2026-12-28 11:53:04.653', N'6', N'1');
INSERT INTO [dbo].[flyway_schema_history] ([installed_rank], [version], [description], [type], [script], [checksum], [installed_by], [installed_on], [execution_time], [success]) VALUES (N'6', NULL, N'open orders', N'SQL', N'R__open_orders.sql', N'181210446', N'sa', N'2026-12-28 11:53:04.700', N'4', N'1');
GO
