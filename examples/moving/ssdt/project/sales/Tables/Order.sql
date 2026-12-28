CREATE TABLE [sales].[Order]
(
    [OrderId] BIGINT IDENTITY(1, 1) NOT NULL CONSTRAINT [PK_Order] PRIMARY KEY,
    [CustomerId] INT NOT NULL CONSTRAINT [FK_Order_Customer] REFERENCES [dbo].[Customer] ([CustomerId]),
    [Total] MONEY NOT NULL CONSTRAINT [CK_Order_Total] CHECK ([Total] >= 0)
);
GO
CREATE INDEX [IX_Order_Customer] ON [sales].[Order] ([CustomerId]) INCLUDE ([Total]);
