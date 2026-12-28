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
