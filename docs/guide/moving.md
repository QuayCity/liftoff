# Moving from another tool

How to go to LiftOff from [Liquibase](#liquibase), [Atlas](#atlas), [DbUp](#dbup),
[golang-migrate](#golang-migrate), [dbmate](#dbmate), [EF Core](#ef-core), [Alembic](#alembic),
[SQL database projects (SSDT)](#sql-database-projects-ssdt), [pgroll](#pgroll) or
[Bytebase](#bytebase). For Flyway, LiftOff converts the project for you: see
[Moving from Flyway](flyway.md).

Your data and your tables stay as they are. The old tool's own tables stay too, so you can go back.

## Two ways

| | A new start | Keep the scripts |
| --- | --- | --- |
| what you get | one script, `B0001`, with everything the database has now; new work starts at `V0002` | the old scripts, renamed to LiftOff's names |
| how | `liftoff adopt` | rename the files, then `liftoff baseline` on each database |
| good for | every tool, and long histories | tools whose migrations are SQL files |
| checked by LiftOff | yes: `B0001` is built on the scratch database and compared with the real one | with `check --drift`, which you run yourself |

When in doubt, take the new start. The old scripts are still in git.

## Before you start

1. Bring every environment up to date with the old tool, and finish what is half done.
2. Stop the old tool: its step in the pipeline, and the code in your application that runs migrations
   when it starts. Two tools must not change the same database.
3. Make the LiftOff project in a new folder, with a scratch database (see
   [Project files and connections](configuration.md)):

   ```sh
   liftoff init --name shop --engine postgresql
   ```

4. Leave the old tool's table out of comparisons, in `liftoff.toml`. Its name is in the section about
   your tool:

   ```toml
   [[project.filters]]
   action = "exclude"
   object = "table"
   pattern = "schema_migrations"
   ```

Try it on a restored copy of production first.

## A new start

```sh
liftoff -e prod adopt        # writes B0001 from production, checks it, and records it there
liftoff -e test migrate      # compares test with B0001, and records it when they are the same
```

If test differs from production, `migrate` lists the differences and changes nothing. What to do then,
and everything else about `adopt`, is in [Existing databases](existing-databases.md).

`B0001` has the schema, not the rows. For tables whose rows belong to the schema, such as countries
or status codes, see [Reference data](configuration.md#reference-data).

## Keep the scripts

1. Copy the scripts to `migrations`, named `V<version>__<description>.sql`. A script that undoes one
   has the same name with a `U`. The sections below have a command for it.
2. Look up in the old tool which version each database is at, and record that. Nothing runs:

   ```sh
   liftoff -e prod baseline --version 20261102120000 --description "from dbmate"
   ```

   Scripts up to that version never run there. Later ones wait for the next `migrate`, so a test
   database that is behind can catch up with LiftOff.
3. Check it. This builds a scratch database from the scripts and compares it with the real one:

   ```sh
   liftoff -e prod check --drift
   ```

   **Do not skip this step.** `Drift: none` means the scripts and the version are right. Anything else
   is something the old tool did that the scripts do not, or a wrong version.
4. Do the same for every environment.

A version says that everything before it has run too. If the old tool skipped a script on one
database, run it there first, or take the new start.

New scripts get the next number: after `V20261102120000` comes `V20261102120001`.

The commands below are for bash (on Windows: Git Bash), except the one for DbUp. `old` is the folder
with the old scripts. They only copy.

## Liquibase

**Its tables:** `DATABASECHANGELOG` and `DATABASECHANGELOGLOCK`. One filter covers both. Filters look at
capitals: write it as the table is in your database, which is in small letters on PostgreSQL, and in
capitals on most others:

```toml
pattern = "DATABASECHANGELOG*"
```

**A new start** is the simplest way, whatever the format of your changelog.

**Keep the scripts**, with a changelog in SQL: make a file per changeset, in the order of the
changelog.

| in the changelog | in LiftOff |
| --- | --- |
| `--changeset ann:1` | a file, `V0001__create_customers.sql` |
| `--rollback DROP TABLE …` | the same without `--rollback`, in `U0001__create_customers.sql` |
| `runOnChange:true` | a [repeatable script](scripts.md#repeatable-scripts), `R__customer_totals.sql` |
| `context:test` | [`-- liftoff:for test`](scripts.md#scripts-for-some-environments-only): the names of environments, not contexts |
| `--preconditions` with an SQL check | [`-- liftoff:require`](scripts.md#conditions) |
| `${name}` with a property | the same, with the value in [placeholders](configuration.md#placeholders) |
| `runInTransaction:false` | nothing: LiftOff sees which statements cannot run in a transaction |
| `endDelimiter:/` or `;;` | the way your engine does it: `GO`, `DELIMITER` or `/` |

**A changelog in XML, YAML or JSON** has no SQL in it. Liquibase can write the SQL, without a
database:

```sh
liquibase update-sql --changelog-file=changelog.xml --url="offline:postgresql?outputLiquibaseSql=none"
```

Each changeset starts with a line `-- Changeset …`; make a file of each. Use the type of your own
database in the URL. Changesets that depend on a context or a precondition may come out
differently per environment, so `check --drift` matters even more here.

## Atlas

**Its table:** `atlas_schema_revisions`, in a schema of its own on PostgreSQL and SQL Server. You need
a filter only if you moved it to one of the `schemas` in `liftoff.toml`, or on an engine without
schemas.

**Keep the scripts:** versioned migrations are SQL files already. `atlas.sum` is not needed.

```sh
for f in old/*.sql; do
  n=$(basename "$f" .sql)
  case $n in *_*) d=${n#*_};; *) d=migration;; esac
  cp "$f" "migrations/V${n%%_*}__$d.sql"
done
```

The version of each database is in `atlas migrate status`. Lines like `-- atlas:txmode none` may
stay; LiftOff reads them as comments, and sees for itself which statements cannot run in a
transaction.

**If you describe the schema** and let Atlas work out the changes (`atlas schema apply`), take the new
start. The [schema model](schema-model.md) then has a file per object, in SQL: you change the file, and
LiftOff writes the migration.

## DbUp

**Its table:** `SchemaVersions`, unless you gave it another name with `JournalToSqlTable`.

**Keep the scripts:** DbUp runs them in the order of their names, and LiftOff by number. This numbers
them, in PowerShell:

```powershell
$i = 0
Get-ChildItem old/*.sql | Sort-Object Name | ForEach-Object {
  $i++
  Copy-Item $_ ('migrations/V{0:D4}__{1}.sql' -f $i, ($_.BaseName -replace '\W+', '_'))
}
```

Check that the order is the one in `SchemaVersions`, above all when scripts are in more than one folder
or group. The version of a database is the number of the last script in that table.

- Variables: `$name$` becomes `${name}`, with the value in [placeholders](configuration.md#placeholders).
- Scripts of the type `RunAlways`, or with a `NullJournal`: make them
  [repeatable](scripts.md#repeatable-scripts), `R__….sql`. LiftOff runs those when they change. For
  something that must run on every deploy, use a [callback](scripts.md#callbacks).
- Scripts in C# (`IScript`) do not carry over. Write them as SQL, or take the new start.

## golang-migrate

**Its table:** `schema_migrations`, unless you gave it another name with `x-migrations-table`.

**Keep the scripts:**

```sh
for f in old/*.up.sql;   do n=$(basename "$f" .up.sql);   cp "$f" "migrations/V${n%%_*}__${n#*_}.sql"; done
for f in old/*.down.sql; do n=$(basename "$f" .down.sql); cp "$f" "migrations/U${n%%_*}__${n#*_}.sql"; done
```

The version of a database is the one row in `schema_migrations`. If `dirty` is true there, repair
that with golang-migrate first.

## dbmate

**Its table:** `schema_migrations`.

**Keep the scripts:** a dbmate file has both directions. This splits them:

```sh
for f in old/*.sql; do
  n=$(basename "$f"); name="${n%%_*}__${n#*_}"
  awk '/^-- migrate:up/{d=0;next} /^-- migrate:down/{d=1;next} !d' "$f" > "migrations/V$name"
  awk '/^-- migrate:up/{d=0;next} /^-- migrate:down/{d=1;next}  d' "$f" > "migrations/U$name"
done
```

Delete the `U` files that are empty. The version of a database is the highest one in `schema_migrations`;
`dbmate status` shows whether an older one was skipped. `transaction:false` is not needed: LiftOff
sees which statements cannot run in a transaction.

## EF Core

**Its table:** `__EFMigrationsHistory`.

**Decide first who writes the migrations.** With LiftOff, you no longer run `dotnet ef migrations add`
and `database update`. You change the dev database, LiftOff writes the script, and the classes in
your code follow the database. Remove `Database.Migrate()` from your application.

**A new start** is the simplest way.

**Keep the scripts:** export them one by one, from the migration before to the migration itself. `0` is
the start:

```sh
dotnet ef migrations script 0 CreateCustomers --no-transactions -o migrations/V0001__CreateCustomers.sql
dotnet ef migrations script CreateCustomers AddPhone --no-transactions -o migrations/V0002__AddPhone.sql
```

- Leave out `--idempotent`: LiftOff keeps track of what ran.
- The scripts also fill `__EFMigrationsHistory`. That does no harm; you may take those lines out,
  from all of them at once.
- They are saved with a byte order mark, which `lint` mentions. They run; saving them as UTF-8
  without signature ends the message.

## Alembic

**Its table:** `alembic_version`.

**Decide first who writes the migrations**, as with EF Core: with LiftOff, `alembic revision
--autogenerate` and `upgrade` stop.

**A new start** is the simplest way.

**Keep the scripts:** export them one by one, oldest first (`alembic history` shows the order):

```sh
alembic upgrade base:a1 --sql > migrations/V0001__customers.sql
alembic upgrade a1:b2 --sql > migrations/V0002__orders.sql
```

- Take out the lines `BEGIN;` and `COMMIT;`: LiftOff already runs each script in a transaction.
- The scripts also make and fill `alembic_version`. That does no harm; you may take those lines out,
  from all of them at once.
- A migration that reads from the database cannot be exported this way. Write that one by hand, or
  take the new start.

## SQL database projects (SSDT)

A database project says what the database must look like, and has no migrations. So take the new
start:

1. Publish the project everywhere one last time.
2. `liftoff -e prod adopt`
3. `liftoff model` on a dev database that is at `B0001` writes the [schema model](schema-model.md): a file
   per object, like the project had. From then on you change the dev database or those files, and
   LiftOff writes the migration that you review.

| in the project | in LiftOff |
| --- | --- |
| the `.sql` file of each object | `schema-model/` |
| the post-deployment script | a [repeatable script](scripts.md#repeatable-scripts) or a [callback](scripts.md#callbacks); for fixed rows, [reference data](configuration.md#reference-data) |
| the pre-deployment script | a callback, or the migration itself |
| SQLCMD variables, `$(name)` | [placeholders](configuration.md#placeholders), `${name}` |
| the refactor log | not needed; its table, `__RefactorLog`, needs a filter |
| a publish profile | an environment |

A renamed column looks like a dropped and a new one to any tool that compares. Check the script that
LiftOff writes, and change it to a rename where you meant that.

## pgroll

**Its table** is in a schema of its own, `pgroll`, so it needs no filter.

**Finish every migration first**, on every environment:

```sh
pgroll complete
```

While a migration is busy, the tables have temporary columns and triggers, and `adopt` would take
those over.

Then take the new start. Its migrations are not SQL, and what makes pgroll special, the old and
the new schema side by side, does not exist in LiftOff. You do that in steps: add the new column, move
the data ([in batches](scripts.md#big-changes-in-batches)), and drop the old one in a later release.

Applications that use pgroll set their `search_path` to a schema of one version, such as
`public_02_phone`. Change that to `public` before you drop those schemas.

## Bytebase

Bytebase keeps its own records outside your databases, so there is nothing to filter. Take the
new start.

If your migrations are in git, with names like `001__create_users.sql`, you can keep them: put a `V`
in front, and record each database's version with `baseline`.

Approvals move to where your scripts are: the pull request, and an approval on the pipeline's
environment (see [Teams, branches and pipelines](teams-and-pipelines.md#pipelines)).

## Another tool

The new start works for every tool, and for a database without one. Look up the name of the table the
tool uses, and filter it out.
