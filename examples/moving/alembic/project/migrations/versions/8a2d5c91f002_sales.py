"""orders, in a schema of their own

Revision ID: 8a2d5c91f002
Revises: 3f1c0a7be001
"""
import sqlalchemy as sa
from alembic import op

revision = "8a2d5c91f002"
down_revision = "3f1c0a7be001"


def upgrade() -> None:
    op.execute("CREATE SCHEMA sales")
    op.create_table(
        "orders",
        sa.Column("id", sa.BigInteger, sa.Identity(always=True), primary_key=True),
        sa.Column("customer_id", sa.BigInteger, sa.ForeignKey("customers.id", ondelete="CASCADE"), nullable=False),
        sa.Column("status", sa.Enum("new", "paid", "sent", name="order_status", schema="sales"), server_default="new", nullable=False),
        sa.Column("total", sa.Numeric(12, 2), nullable=False),
        sa.CheckConstraint("total >= 0", name="total_positive"),
        schema="sales",
    )
    op.create_index("orders_customer", "orders", ["customer_id"], schema="sales")
    op.execute(
        """
        CREATE FUNCTION sales.order_total(customer bigint) RETURNS numeric LANGUAGE sql STABLE AS $$
            SELECT coalesce(sum(total), 0) FROM sales.orders WHERE customer_id = customer
        $$
        """
    )
    op.execute("CREATE VIEW sales.customer_totals AS SELECT id, name, sales.order_total(id) AS total FROM customers")


def downgrade() -> None:
    op.execute("DROP SCHEMA sales CASCADE")
