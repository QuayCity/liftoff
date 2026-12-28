CREATE TABLE [dbo].[Customer]
(
    [CustomerId] int IDENTITY(1, 1) NOT NULL CONSTRAINT [PK_Customer] PRIMARY KEY,
    [Name] nvarchar(200) NOT NULL,
    [Email] nvarchar(320) NOT NULL CONSTRAINT [UQ_Customer_Email] UNIQUE,
    [CreatedOn] datetime2(3) NOT NULL CONSTRAINT [DF_Customer_CreatedOn] DEFAULT (sysutcdatetime())
);
GO
