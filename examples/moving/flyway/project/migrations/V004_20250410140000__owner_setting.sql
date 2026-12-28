CREATE TABLE [dbo].[Setting] ([Name] [nvarchar] (50) NOT NULL CONSTRAINT [PK_Setting] PRIMARY KEY, [Value] [nvarchar] (200) NOT NULL)
GO
INSERT INTO [dbo].[Setting] ([Name], [Value]) VALUES (N'owner', N'${owner}')
GO
