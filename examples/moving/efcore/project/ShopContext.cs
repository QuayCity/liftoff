using Microsoft.EntityFrameworkCore;

namespace WebShop;

public class Customer
{
    public int Id { get; set; }
    public required string Name { get; set; }
    public required string Email { get; set; }
    public List<Order> Orders { get; } = [];
}

public class Order
{
    public long Id { get; set; }
    public Customer Customer { get; set; } = null!;
    public decimal Total { get; set; }
    public DateTime PlacedOn { get; set; }
}

public class ShopContext : DbContext
{
    protected override void OnConfiguring(DbContextOptionsBuilder options) =>
        options.UseSqlServer("Server=localhost,51433;Database=webshop_dev;TrustServerCertificate=true");

    protected override void OnModelCreating(ModelBuilder model)
    {
        model.HasSequence<long>("InvoiceNumber", "sales");
        model.Entity<Customer>(e =>
        {
            e.ToTable("Customers");
            e.Property(c => c.Name).HasMaxLength(200);
            e.Property(c => c.Email).HasMaxLength(320);
            e.HasIndex(c => c.Email).IsUnique();
            e.HasData(new Customer { Id = 1, Name = "Zoë", Email = "zoe@example.com" });
        });
        model.Entity<Order>(e =>
        {
            e.ToTable("Orders", "sales", t => t.HasCheckConstraint("CK_Orders_Total", "[Total] >= 0"));
            e.Property(o => o.Total).HasPrecision(12, 2);
            e.Property(o => o.PlacedOn).HasDefaultValueSql("sysutcdatetime()");
        });
    }
}

public static class Program
{
    public static void Main() { }
}
