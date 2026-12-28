CREATE TABLE [dbo].[Customer]
(
    [CustomerId] INT IDENTITY(1, 1) NOT NULL CONSTRAINT [PK_Customer] PRIMARY KEY,
    [Name] NVARCHAR(200) NOT NULL,
    [Email] NVARCHAR(320) NOT NULL CONSTRAINT [UQ_Customer_Email] UNIQUE,
    [CreatedOn] DATETIME2(3) NOT NULL CONSTRAINT [DF_Customer_CreatedOn] DEFAULT (sysutcdatetime())
);
