CREATE PROCEDURE [sales].[AddOrder] @CustomerId INT, @Total MONEY
AS
BEGIN
    SET NOCOUNT ON;
    INSERT INTO [sales].[Order] ([CustomerId], [Total]) VALUES (@CustomerId, @Total);
END
