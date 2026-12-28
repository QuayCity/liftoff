# Unit tests

A function that rounds a discount, a trigger that keeps a total, a constraint that must refuse a
row: these can have tests, like any other code. Put them in the `tests` folder and run

```sh
liftoff test
```

LiftOff rebuilds the scratch database from your migration scripts, runs the tests on it and shows
what failed, with the file and line. Tests never run on another database: `liftoff test` refuses an
environment that does not have the role `scratch`.

| kind | engine | what it needs |
| --- | --- | --- |
| [tSQLt](#tsqlt) | SQL Server | its install script, in your project |
| [Plain SQL](#plain-sql) | all | nothing |
| [pgTAP](#pgtap) | PostgreSQL | the extension on the server |
| [utPLSQL](#utplsql) | Oracle | installed on the server |
| [.NET](#net) (xUnit, NUnit, MSTest) | all | the .NET SDK |

**[Setting up unit tests, step by step](tests-setup.md)** has a complete example for each kind: what to
install, the settings, the files and what you should see. This page has the details.

LiftOff sees which kind a file is by what is in it, and one project can mix them. To start:

```sh
liftoff test --new tsqlt      # or sql, pgtap, utplsql, dotnet: writes an example
liftoff test --check          # can the tests run here? says what is missing, and what to do
```

## tSQLt

[tSQLt](https://tsqlt.org) is a test framework in T-SQL. LiftOff does not contain it and does not
download it:

1. Download it from tsqlt.org and put `tSQLt.class.sql` and `PrepareServer.sql` in your project, for
   instance in `tools/tSQLt`.
2. Name the install script in `liftoff.toml`:

   ```toml
   [test]
   tsqlt = "tools/tSQLt/tSQLt.class.sql"
   ```

3. Prepare the server of your scratch database, once:

   ```sh
   liftoff test --prepare-server
   ```

   This runs tSQLt's own `PrepareServer.sql`: it switches CLR on for the whole server and has the
   server trust the key that tSQLt is signed with. It needs a login with `CONTROL SERVER`. Do this
   on a development server or a container, not on production.

Then write tests as you do now:

```sql
EXEC tSQLt.NewTestClass 'Orders';
GO
CREATE PROCEDURE Orders.[test that the total adds up]
AS
BEGIN
  EXEC tSQLt.FakeTable 'dbo.orders';
  INSERT INTO dbo.orders (amount) VALUES (2), (3);

  DECLARE @total int = dbo.order_total();

  EXEC tSQLt.AssertEquals @Expected = 5, @Actual = @total;
END;
GO
```

`liftoff test` installs tSQLt on the scratch database (only when it is not there, or another
version is), creates your test classes, runs them and reads the results. A few things to know:

- A file may have a whole class, or one test. For a file with only `CREATE PROCEDURE Orders.[test …]`,
  as many tools save them, LiftOff makes the class.
- Make a class in one file only. A second `NewTestClass 'Orders'` would remove the tests of the
  first, so LiftOff reports that instead of running.
- tSQLt and the test classes stay on the scratch database after a run, so you can open it in SQL
  Server Management Studio and run one with `EXEC tSQLt.Run 'Orders'`. They are never part of a
  migration, a comparison or the schema model, unless a test class has the name of a schema in
  `schemas`.
- Do not put a `USE` line in a test; LiftOff refuses it, since the tests would go to that database.
- Azure SQL Database: the last tSQLt that installs there is 1.0.5873.27393. A container with SQL
  Server as scratch database works with every version.

## Plain SQL

A file is one test. It runs in a transaction that is rolled back, so tests do not see each other's
rows. After `-- liftoff:expect` comes a query, on one line, that must give 1 or true:

```sql
insert into customers (email) values ('a@example.com');
insert into orders (customer_id, total) select id, 12.5 from customers;

-- liftoff:expect select count(*) from customer_totals where spent = 12.5
```

A test fails when a query gives something else, or when a statement fails. Its class is its folder
in `tests`.

A plain SQL test cannot have `COMMIT` or `ROLLBACK`, or a statement that cannot be rolled back. On
MySQL and Oracle that includes every `CREATE` and `ALTER`, which commit at once.

## pgTAP

Files with [pgTAP](https://pgtap.org) tests, as `pg_prove` runs them: with `SELECT plan(…)` and
`finish()`, or with `runtests()`. The extension must be on the server (package
`postgresql-<version>-pgtap`). LiftOff creates it in a schema of its own, `liftoff_pgtap`, and drops
it after the tests. If your migrations create the extension, LiftOff uses that one.

`BEGIN`, `ROLLBACK` and psql's settings (`\set`, `\pset`) may stay in the files. `\i` may not.

## utPLSQL

Packages with [utPLSQL](https://www.utplsql.org) annotations (`--%suite`, `--%test`). utPLSQL must be
installed on the server, where a DBA does that once. LiftOff creates the packages, runs them and
drops them again.

Leave an empty line after `--%suite`: without it utPLSQL reads the package as one without tests.

## .NET

A folder in `tests` with a `.csproj`, `.fsproj` or `.vbproj` runs with `dotnet test`. The tests get
the scratch database, already built, in two environment variables:

| variable | what |
| --- | --- |
| `LIFTOFF_TEST_CONNECTION` | its connection string for .NET (SqlClient, Npgsql, MySqlConnector, ODP.NET or Microsoft.Data.Sqlite) |
| `LIFTOFF_TEST_ENGINE` | `sqlserver`, `postgresql`, `mysql`, `oracle` or `sqlite` |

LiftOff does not roll back what a .NET test does. `dotnet test` may download packages from the
sources in your NuGet settings.

A .NET project is a program that runs with your rights, so the desktop app and VS Code ask before
they run it. `--no-dotnet` leaves those projects out.

## Results

| outcome | means |
| --- | --- |
| ok | it passed |
| FAILED | the test says something is wrong: exit code 19 |
| ERROR | the test could not run, or not to its end: exit code 20 |
| skipped | the test says so itself |

What cannot run is never left out in silence. If tSQLt, an extension or the .NET SDK is missing,
nothing runs and the exit code is 20. The same goes for a name that matches no test.

| option | what |
| --- | --- |
| `--class`, `--test` | only the tests with this name; `*` and `?` may be in it |
| `--path` | only the tests in this file or folder |
| `--no-rebuild` | use the scratch database as it is: faster while you write a test |
| `--list` | the test files and the tests in them, without running anything |
| `--require-tests` | fail when there are no tests at all |
| `--junit FILE` | also write JUnit XML, for a CI server |
| `--report FILE` | also write an HTML report |

`liftoff --statement-timeout 30s test` stops a test in the database that takes longer.

## In a pipeline

`liftoff ci` adds the tests to the checks on pull requests when the project has any (see
[Pipelines](teams-and-pipelines.md#pipelines)). A throwaway database is started for them, and the
results are shown by Azure DevOps, GitLab and Jenkins, and kept as a file on GitHub. For tSQLt the
job prepares the server itself; commit the tSQLt scripts with your project.

`migrate` does not look at the tests. To keep a change with a failing test out of an environment,
make the check required on the pull request.

## In the desktop app and VS Code

- Desktop app: the **Tests** screen runs them and shows each result, and writes an example when
  there are none.
- VS Code: the tests are in the **Testing** view, where you can run one, a file or everything, and
  jump to the line that failed.

## Settings

Both are optional; `tsqlt` is needed for tSQLt tests. The other kinds have no settings of their own.

```toml
[test]
folder = "tests"                             # the default
tsqlt = "tools/tSQLt/tSQLt.class.sql"        # SQL Server
```
