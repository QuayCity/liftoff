IF NOT EXISTS (SELECT 1 FROM [dbo].[Customer])
    INSERT INTO [dbo].[Customer] ([Name], [Email]) VALUES (N'Zoë', N'zoe@example.com');
