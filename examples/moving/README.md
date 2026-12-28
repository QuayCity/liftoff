# Example projects of other tools

One small shop per tool that LiftOff can take over, to try the wizard on, or `liftoff import`:

| folder | tool | database |
| --- | --- | --- |
| `flyway` | Flyway, as its desktop app writes a project | SQL Server |
| `flyway-postgresql` | Flyway, the command line | PostgreSQL |
| `liquibase` | Liquibase, changelogs in SQL | PostgreSQL |
| `atlas` | Atlas | PostgreSQL |
| `dbup` | DbUp | SQL Server |
| `golang-migrate` | golang-migrate | MySQL |
| `dbmate` | dbmate | PostgreSQL |
| `efcore` | EF Core | SQL Server |
| `alembic` | Alembic | PostgreSQL |
| `ssdt` | a SQL database project | SQL Server |
| `pgroll` | pgroll | PostgreSQL |
| `bytebase` | Bytebase | PostgreSQL |
| `none` | a database without a tool | SQLite |

In each: `project`, the project as that tool has it, and `database.sql`, which makes the database as the
tool left it, with the tool's own tables. The passwords are made up, for the test databases of
`docker-compose.yml`.

## Trying one

1. Start the test databases: `docker compose up -d`.
2. Make an empty database `webshop_dev`, and run `database.sql` on it.
3. Make another empty database, for scratch. Everything in it gets erased.
4. In LiftOff, choose **Move to LiftOff…** (VS Code: **LiftOff: Move from Another Tool**), and the `project`
   folder.

## The tests

`packages/liftoff/test/move-examples.test.ts` takes every example through all steps of the wizard: with its
own scripts, and with a new start. It then builds an empty database from the new project, which must be the same.
It needs the databases, and none of the tools.

After changing an example, let its own tool make `database.sql` again. That needs Docker:

```sh
cd packages/liftoff
node scripts/move-examples.ts dbup
```
