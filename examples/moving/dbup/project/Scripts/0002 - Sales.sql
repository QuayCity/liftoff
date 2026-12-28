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
