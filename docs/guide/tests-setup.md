# Setting up unit tests, step by step

A complete example for each kind of test: the files, the settings, what to install and what you
should see. What the tests can do, and every option, is in [Unit tests](tests.md).

- [Which kind?](#which-kind)
- [What every project needs](#what-every-project-needs)
- [tSQLt](#tsqlt) (SQL Server)
- [Plain SQL](#plain-sql) (every engine)
- [pgTAP](#pgtap) (PostgreSQL)
- [utPLSQL](#utplsql) (Oracle)
- [.NET](#net) (every engine)
- [In a pipeline](#in-a-pipeline)
- [When something is missing](#when-something-is-missing)

## Which kind?

```mermaid
flowchart TD
    A{Do you have tests already?} -->|yes| B[Keep that kind]
    A -->|no| C{Do you want to install<br/>something on the server?}
    C -->|no| D[Plain SQL]
    C -->|yes| E{Which database?}
    E -->|SQL Server| F[tSQLt]
    E -->|PostgreSQL| G[pgTAP]
    E -->|Oracle| H[utPLSQL]
    E -->|MySQL or SQLite| D
    A -->|I write C#, and want<br/>to test in that| I[.NET]
```

| | Where you install something | Rolled back after each test |
| --- | --- | --- |
| tSQLt | in the project (two files), and once on the server | yes, by tSQLt |
| Plain SQL | nowhere | yes, by LiftOff |
| pgTAP | on the server | yes, by LiftOff |
| utPLSQL | on the server | yes, by utPLSQL |
| .NET | on your computer and the pipeline | no: your test does that |

## What every project needs

**A scratch database.** LiftOff empties it and builds it from your migration scripts before the
tests, so it must hold nothing you want to keep. Each developer has their own, so its connection
goes in `liftoff.user.toml`, which is not in git:

```toml
[environments.scratch]
url = "sqlserver://localhost:1433;databaseName=shop_scratch;encrypt=true;trustServerCertificate=true"
user = "sa"
password = "…"        # or let an app keep it in the keychain
role = "scratch"
```

`role = "scratch"` is what counts, not the name. LiftOff refuses to run tests on anything else. With a
dev environment in the project, `liftoff create-scratch` makes the database and these lines for you.

**A `tests` folder** next to `migrations`. Its sub-folders are yours to choose.

What happens when you run `liftoff test`:

```mermaid
sequenceDiagram
    participant You
    participant LiftOff
    participant S as Scratch database
    You->>LiftOff: liftoff test
    LiftOff->>LiftOff: find the files in tests/, and see which kind each is
    LiftOff->>S: is everything there that they need?
    alt something is missing
        LiftOff-->>You: what, and how to fix it (exit code 20)
    else
        LiftOff->>S: empty it, and run the migration scripts
        LiftOff->>S: run the tests
        S-->>LiftOff: results
        LiftOff-->>You: passed (0) or failed (19), with file and line
    end
```

**Two settings**, both in `liftoff.toml`, and both optional:

| in `[test]` | default | what |
| --- | --- | --- |
| `folder` | `"tests"` | the folder with the tests, inside the project folder |
| `tsqlt` | none | the tSQLt install script. Only for tSQLt, and needed there |

The other kinds have no settings of their own.

Every example below tests the same thing: a table `orders`, and a function `order_total` that adds up
the orders of one customer.

## tSQLt

### 1. A server for the scratch database

A container is the easy way, since tSQLt needs a setting that counts for the whole server. SQL
Server on your computer works too.

```sh
docker run -d --name shop-sql -e ACCEPT_EULA=Y -e 'MSSQL_SA_PASSWORD=Liftoff!2026' -p 1433:1433 mcr.microsoft.com/mssql/server:2022-latest
```

Make an empty database `shop_scratch` on it.

### 2. The files

Download tSQLt from [tsqlt.org](https://tsqlt.org/downloads/), unpack it, and copy two of its files to
your project. Commit them: the pipeline and your colleagues then use the same version.

```
shop/
├── liftoff.toml
├── liftoff.user.toml              (not in git)
├── migrations/
│   └── V0001__orders.sql
├── tests/
│   └── Orders/
│       └── Orders.sql
└── tools/
    └── tSQLt/
        ├── PrepareServer.sql      from the download
        └── tSQLt.class.sql        from the download
```

### 3. The settings

`liftoff.toml`:

```toml
[project]
name = "shop"
engine = "sqlserver"
schemas = ["dbo"]

[test]
tsqlt = "tools/tSQLt/tSQLt.class.sql"
```

LiftOff looks for `PrepareServer.sql` in the same folder.

### 4. Prepare the server, once

```console
$ liftoff test --check
ok      tSQLt: tSQLt 1.0.8083.3529 to install, from tools/tSQLt/tSQLt.class.sql
MISSING tSQLt: CLR is off on this server, and tSQLt needs it
          Run `liftoff test --prepare-server` once, with a login that has CONTROL SERVER: …

$ liftoff test --prepare-server
The server is ready for tSQLt

$ liftoff test --check
ok      tSQLt: tSQLt 1.0.8083.3529 to install, from tools/tSQLt/tSQLt.class.sql
ok      tSQLt: CLR is on
ok      tSQLt: the server trusts tSQLt
```

You do not install tSQLt itself: LiftOff does that on the scratch database when the tests run.

### 5. A migration and its tests

`migrations/V0001__orders.sql`:

```sql
CREATE TABLE dbo.orders (
  id int IDENTITY PRIMARY KEY,
  customer nvarchar(50) NOT NULL,
  amount decimal(10, 2) NOT NULL
);
GO
CREATE FUNCTION dbo.order_total (@customer nvarchar(50)) RETURNS decimal(10, 2) AS
BEGIN
  RETURN (SELECT COALESCE(SUM(amount), 0) FROM dbo.orders WHERE customer = @customer);
END;
```

`tests/Orders/Orders.sql`:

```sql
EXEC tSQLt.NewTestClass 'Orders';
GO
CREATE PROCEDURE Orders.[test that the total adds up the orders of one customer]
AS
BEGIN
  -- An empty copy of the table, without its constraints. tSQLt puts the real one back afterwards.
  EXEC tSQLt.FakeTable 'dbo.orders';
  INSERT INTO dbo.orders (customer, amount) VALUES ('Ann', 2), ('Ann', 3), ('Bob', 10);

  DECLARE @actual decimal(10, 2) = dbo.order_total('Ann');

  EXEC tSQLt.AssertEquals @Expected = 5, @Actual = @actual;
END;
GO
CREATE PROCEDURE Orders.[test that a customer without orders has a total of 0]
AS
BEGIN
  EXEC tSQLt.FakeTable 'dbo.orders';

  DECLARE @actual decimal(10, 2) = dbo.order_total('Nobody');

  EXEC tSQLt.AssertEquals @Expected = 0, @Actual = @actual;
END;
GO
```

- The name of a test must start with `test`: that is how tSQLt finds it.
- One file per class is the simplest. One file per test works as well.

### 6. Run them

```console
$ liftoff test
Rebuilding scratch database 'scratch' from migrations
Applied V0001__orders.sql in 360 ms
Running the tSQLt tests
Installing tSQLt 1.0.8083.3529 on the scratch database
ok      Orders / test that a customer without orders has a total of 0
ok      Orders / test that the total adds up the orders of one customer
2 passed, 0 failed
```

A test that fails says why, and where it is:

```console
$ liftoff test --no-rebuild --class Orders
ok      Orders / test that a customer without orders has a total of 0
FAILED  Orders / test that the total adds up the orders of one customer  (tests/Orders/Orders.sql:3)
          Expected: <6> but was: <5.00>
1 passed, 1 failed
```

### Where tSQLt is, and where it is not

```mermaid
flowchart LR
    subgraph project [Your project, in git]
        M[migrations/]
        T[tests/]
        F[tools/tSQLt/]
    end
    M -->|liftoff test| S[(scratch)]
    T -->|liftoff test| S
    F -->|liftoff test| S
    M -->|liftoff migrate| P[(test and production)]
```

`migrate` only reads `migrations/`, so tSQLt and your tests never reach test or production.

## Plain SQL

Nothing to install, on every engine. This example is for PostgreSQL.

```
shop/
├── liftoff.toml
├── liftoff.user.toml
├── migrations/
│   └── V0001__orders.sql
└── tests/
    └── orders/
        └── total.sql
```

**Settings:** none. `liftoff.toml` only has the project itself:

```toml
[project]
name = "shop"
engine = "postgresql"
schemas = ["public"]
```

`migrations/V0001__orders.sql`:

```sql
create table orders (
  id int generated always as identity primary key,
  customer text not null,
  amount numeric(10, 2) not null check (amount > 0)
);

create function order_total(name text) returns numeric language sql stable as
$$ select coalesce(sum(amount), 0) from orders where customer = name $$;
```

`tests/orders/total.sql`:

```sql
-- The rows this test needs. They are rolled back afterwards.
insert into orders (customer, amount) values ('Ann', 2), ('Ann', 3), ('Bob', 10);

-- What must be true: one line each, and each gives 1 or true.
-- liftoff:expect select order_total('Ann') = 5
-- liftoff:expect select order_total('Nobody') = 0
```

```console
$ liftoff test
Applied V0001__orders.sql in 844 ms
Running tests/orders/total.sql
ok      orders / total
1 passed, 0 failed
```

The file is one test. Its name is the file's name, `total`, and its class is the folder, `orders`.

SQL Server and Oracle have no `true`, so ask for a 1 there:

| engine | the same line |
| --- | --- |
| PostgreSQL, MySQL, SQLite | `-- liftoff:expect select order_total('Ann') = 5` |
| SQL Server | `-- liftoff:expect select case when dbo.order_total('Ann') = 5 then 1 else 0 end` |
| Oracle | `-- liftoff:expect select case when order_total('Ann') = 5 then 1 else 0 end from dual` |

(SQLite has no functions of its own in the database; test a view or a trigger there.)

## pgTAP

### 1. Put the extension on the server

This is about the server's files, so not something you can do with SQL. In a container:

```sh
docker run -d --name shop-pg -e POSTGRES_PASSWORD=liftoff -p 5432:5432 postgres:17
docker exec shop-pg sh -c 'apt-get update -qq && apt-get install -y -qq postgresql-17-pgtap'
docker exec shop-pg createdb -U postgres shop_scratch
```

On Debian or Ubuntu the package is `postgresql-<version>-pgtap`, with the version of your server. The
`alpine` images have no such package. For a cloud service, look at the extensions it offers.

You do not run `CREATE EXTENSION`: LiftOff does, for as long as the tests run.

### 2. The files

```
shop/
├── liftoff.toml
├── liftoff.user.toml
├── migrations/
│   └── V0001__orders.sql          the one of Plain SQL, above
└── tests/
    └── orders.sql
```

**Settings:** none.

`tests/orders.sql`:

```sql
SELECT plan(3);

INSERT INTO orders (customer, amount) VALUES ('Ann', 2), ('Ann', 3), ('Bob', 10);

SELECT has_table('orders');
SELECT is(order_total('Ann'), 5.00, 'adds up the orders of one customer');
SELECT throws_ok(
  $$ INSERT INTO orders (customer, amount) VALUES ('Ann', -1) $$,
  '23514', NULL, 'refuses a negative amount');

SELECT * FROM finish();
```

`plan(3)` is the number of tests in the file. If another number ran, the file fails.

### 3. Run them

```console
$ liftoff test --check
ok      pgTAP: pgTAP 1.3.4 to create, in a schema of its own while the tests run

$ liftoff test
Applied V0001__orders.sql in 7 ms
Running the pgTAP tests
ok      orders / Table orders should exist
ok      orders / adds up the orders of one customer
ok      orders / refuses a negative amount
3 passed, 0 failed
```

## utPLSQL

### 1. Install utPLSQL on the server, once

A DBA does this. In a container, with the `utPLSQL.zip` of
[its releases](https://github.com/utPLSQL/utPLSQL/releases) unpacked in the folder `utPLSQL`:

```sh
docker run -d --name shop-ora -e ORACLE_PASSWORD=liftoff -p 1521:1521 gvenzl/oracle-free:23-slim-faststart
docker cp utPLSQL shop-ora:/tmp/utPLSQL
docker exec -u 0 shop-ora chown -R oracle /tmp/utPLSQL
docker exec -it -w /tmp/utPLSQL/source shop-ora sqlplus "sys/liftoff@//localhost/FREEPDB1 as sysdba" @install_headless.sql ut3 Liftoff_2026 users
```

Wait until the container is ready before the last line (`docker logs shop-ora` says `DATABASE IS READY TO
USE!`). The `chown` is needed: the installer writes in its own folder.

### 2. A user for the scratch database

In Oracle, the scratch database is the schema of a user:

```sql
CREATE USER shop_scratch IDENTIFIED BY Liftoff_2026 QUOTA UNLIMITED ON users;
GRANT CREATE SESSION, CREATE TABLE, CREATE VIEW, CREATE SEQUENCE, CREATE PROCEDURE, CREATE TRIGGER, CREATE TYPE TO shop_scratch;
```

`liftoff.user.toml`:

```toml
[environments.scratch]
url = "oracle://localhost:1521/FREEPDB1"
user = "shop_scratch"
password = "Liftoff_2026"
role = "scratch"
```

### 3. The files

**Settings:** none. `liftoff.toml`:

```toml
[project]
name = "shop"
engine = "oracle"
schemas = []
```

`migrations/V0001__orders.sql`:

```sql
create table orders (
  id number generated always as identity primary key,
  customer varchar2(50) not null,
  amount number(10, 2) not null
);

create or replace function order_total (name varchar2) return number is
  total number;
begin
  select coalesce(sum(amount), 0) into total from orders where customer = name;
  return total;
end;
/
```

`tests/test_orders.sql`:

```sql
create or replace package test_orders as
  --%suite(Orders)

  --%test(adds up the orders of one customer)
  procedure adds_up;

  --%test(a customer without orders has a total of 0)
  procedure without_orders;
end;
/
create or replace package body test_orders as
  procedure adds_up is
  begin
    insert into orders (customer, amount) values ('Ann', 2);
    insert into orders (customer, amount) values ('Ann', 3);
    insert into orders (customer, amount) values ('Bob', 10);
    ut.expect(order_total('Ann')).to_equal(5);
  end;

  procedure without_orders is
  begin
    ut.expect(order_total('Nobody')).to_equal(0);
  end;
end;
/
```

Keep the empty line after `--%suite`: without it utPLSQL finds no tests.

### 4. Run them

```console
$ liftoff test --check
ok      utPLSQL: utPLSQL v3.2.4.4686 on the server

$ liftoff test
Applied V0001__orders.sql in 66 ms
Running the utPLSQL tests
ok      test_orders / adds up the orders of one customer
ok      test_orders / a customer without orders has a total of 0
2 passed, 0 failed
```

## .NET

### 1. The SDK

Install the [.NET SDK](https://dotnet.microsoft.com/download) on your computer. The database server
needs nothing. This example is for SQL Server, with the migration of [tSQLt](#tsqlt) above.

### 2. The project

```console
$ liftoff test --new dotnet
Wrote tests/Database.Tests/Database.Tests.csproj, tests/Database.Tests/ExampleTests.cs, tests/Database.Tests/.gitignore
```

This is an xUnit project with the driver of your engine. You may use a project you have, also with
NUnit or MSTest: put its folder in `tests`.

**Settings:** none. Your test reads the connection from a variable that LiftOff sets, so there is no
password in the code:

```mermaid
flowchart LR
    L[liftoff test] -->|1. builds| S[(scratch)]
    L -->|2. runs dotnet test, with<br/>LIFTOFF_TEST_CONNECTION| D[your test project]
    D -->|3. connects| S
    D -->|4. results| L
```

`tests/Database.Tests/OrderTests.cs`:

```csharp
using Microsoft.Data.SqlClient;
using Xunit;

public class OrderTests
{
    private static readonly string Database = Environment.GetEnvironmentVariable("LIFTOFF_TEST_CONNECTION")!;

    [Fact]
    public void TotalAddsUpTheOrdersOfOneCustomer()
    {
        using var connection = new SqlConnection(Database);
        connection.Open();
        // Rolled back when the test ends: LiftOff does not do that for .NET tests.
        using var transaction = connection.BeginTransaction();
        using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = """
            INSERT INTO dbo.orders (customer, amount) VALUES ('Ann', 2), ('Ann', 3), ('Bob', 10);
            SELECT dbo.order_total('Ann');
            """;
        Assert.Equal(5m, command.ExecuteScalar());
    }
}
```

### 3. Run them

```console
$ liftoff test --check
ok      .NET: tests/Database.Tests/Database.Tests.csproj: .NET SDK 9

$ liftoff test
Applied V0001__orders.sql in 566 ms
Running dotnet test tests/Database.Tests/Database.Tests.csproj
ok      ExampleTests / Answers
ok      OrderTests / TotalAddsUpTheOrdersOfOneCustomer
2 passed, 0 failed
```

To start or debug a test from your editor, set `LIFTOFF_TEST_CONNECTION` there yourself, to the scratch
database that the last `liftoff test` built.

## In a pipeline

`liftoff ci --stage test --stage prod --write` writes the pipeline, and adds the tests to the pull
request checks when the `tests` folder has any:

```mermaid
flowchart LR
    PR[Pull request] --> D[Start an empty<br/>database in a container]
    D --> F[Put on it what<br/>the tests need]
    F --> T[liftoff test]
    T -->|0| OK[Check is green]
    T -->|19 or 20| NO[Check is red]
```

| kind | what the pipeline does for you | what you do |
| --- | --- | --- |
| tSQLt | prepares the server | commit `tSQLt.class.sql` and `PrepareServer.sql` |
| Plain SQL | everything | nothing |
| pgTAP | installs the extension. Not on GitLab | on GitLab: use a database image that has it |
| utPLSQL | | use a database that has it |
| .NET | uses the SDK of the runner. Not on GitLab | on GitLab: use an image that has the SDK |

`liftoff ci` says it when there is something left for you to do. Write the file again
(`--write --force`) when you add the first test, or another kind.

## When something is missing

`liftoff test --check` runs nothing. It says what is missing and how to fix it.

| what it says | what to do |
| --- | --- |
| CLR is off on this server, and tSQLt needs it | `liftoff test --prepare-server`, once per server |
| this server does not trust the key tSQLt is signed with | the same |
| this PostgreSQL server does not have the pgTAP extension | install the package on the server, not on your computer |
| the user may not create an extension on the scratch database | make that user the owner of the scratch database |
| utPLSQL is not on this server, or this user may not use it | install it, or give this user rights on it |
| the .NET SDK is not on this computer | install the SDK; the runtime alone is not enough |
| … is for .NET 10, and the newest SDK here is 9 | install that SDK, or change `TargetFramework` |
