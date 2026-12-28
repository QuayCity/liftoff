# Migration scripts

Migration scripts are plain SQL files in the `migrations/` folder (or the folder named by
`migrations` in `liftoff.toml`). Sub-folders are read too, so you can group them by release.

## Names

```
V0004__add_phone.sql
│ │    │ └─ description: words separated by _, shown as "add phone"
│ │    └─── two underscores
│ └──────── version
└────────── kind
```

| kind | name | runs |
| --- | --- | --- |
| versioned | `V0004__add_phone.sql` | once per database, in version order |
| undo | `U0004__add_phone.sql` | only by `liftoff undo`, to reverse `V0004` |
| repeatable | `R__customer_totals.sql` (no version) | after the versioned scripts, whenever its content changed since it last ran |
| baseline | `B0001__existing_schema.sql` | only on an empty database, instead of every script up to its version |

Files whose names do not follow this pattern are ignored, so a `README.md` or a `seed.sql` can
sit in the folder.

Rules:
- A version is numbers separated by `.` or `_`: `0004`, `1.2`, `2026_10_12`. `1.10` comes after
  `1.9`; `0004` and `4` are the same version.
- Two versioned scripts (or two undo, or two baseline scripts) may not share a version.
- The description is at most 200 characters; the file must be UTF-8.

## Numbering

LiftOff numbers new scripts with four digits: `V0001`, `V0002`, and so on. `generate`, `add`,
`capture` and the apps pick the next number for you:

- after `V0009` comes `V0010`; a baseline script counts too, so after `B0150` comes `V0151`;
- a dotted version goes up in its last part: after `V1.9` comes `V1.10`;
- a project that already uses timestamps (`V20261012.1405`, common in Flyway projects) keeps
  getting timestamps.

From `V9990` on, `migrate` and the apps suggest `liftoff rebaseline --restart`, which replaces
everything with a new `B0001` so the numbering can start again (see
[Teams, branches and pipelines](teams-and-pipelines.md#starting-the-numbering-again)).

Two people on two branches can both write a `V0005`. `liftoff renumber` sorts that out; see
[Teams, branches and pipelines](teams-and-pipelines.md#branches).

## Never edit a script that has run

Each database's history table holds a checksum of every script that ran there. Edit the file
afterwards, and `validate`, `migrate` and `info` notice:

```
V0002__orders.sql changed after it was applied (checksum mismatch)
```

and `migrate` refuses to run until it is sorted out. Put the change in a new script instead.

If the edit was harmless (a comment, formatting) and you want to keep it, `liftoff -e test repair`
accepts the edited file on test. Do that on every environment that ran it.

The checksum ignores line endings and a UTF-8 byte-order mark, so a Windows and a Linux checkout
of the same file match. It is the same checksum Flyway stores.

## How files are saved

Save scripts as UTF-8 without a byte order mark ("UTF-8 without signature" in SQL Server Management
Studio and Visual Studio). LiftOff also runs files with a byte order mark and UTF-16 files, but it
names them in a warning: other tools may not read them, and git shows a UTF-16 file as binary, so
nobody can review it. Saving such a script again as UTF-8 is safe, also after it ran: its checksum
stays the same.

## Commands of psql, sqlcmd and SQL*Plus

A script is SQL. Lines that only a client program understands (`\i other.sql`, `:setvar`,
`EXEC` in SQL*Plus) make `migrate` stop before it runs anything; it names each line and says what to
write instead. These are fine, since LiftOff knows what they mean or they change nothing:

- PostgreSQL: `COPY … FROM stdin;` with its rows, as `pg_dump` writes it, and `\restrict`;
- SQL Server: `GO`, also with a count;
- MySQL: `DELIMITER`;
- Oracle: the `/` after a block, and `SET`, `PROMPT`, `REM`, `SHOW` and `SPOOL` lines, which are skipped.

## Transactions

LiftOff opens and ends the transaction, so leave `COMMIT` and `ROLLBACK` out of a script. With one
of its own, what the script committed cannot be rolled back when a later statement fails: LiftOff
then records the script as failed, as for a script outside a transaction, and `repair` applies. The
rule `own-transaction` ([Rules](rules.md)) reports such scripts.

A script that does not run as one transaction is in the history as failed from the moment it starts,
and gets its real result at the end. So when LiftOff itself is stopped halfway (a cancelled pipeline, a
computer that went down), the next run says so instead of running the script again.

### SQL Server

A script runs as **one transaction**: if any batch fails, everything the script did is rolled
back, nothing is recorded, and the script stays pending. Fix it and run `migrate` again.

Batches are separated by a line with only `GO`, as in SSMS and sqlcmd. `GO 5` runs the batch five
times. Objects that must be first in their batch (`CREATE PROCEDURE`, `CREATE VIEW`,
`CREATE TRIGGER`, `CREATE FUNCTION`) need a `GO` before them; generated scripts have them.

A script holding a statement that cannot run in a transaction (`CREATE DATABASE`,
`ALTER DATABASE`, `BACKUP`, `RESTORE`, `RECONFIGURE`, full-text catalog changes) runs without one.
Keep such statements in a script of their own. Only the statements count, not a comment or a text that
mentions them; when the script runs SQL from a string (`EXEC('…')`, `sp_executesql`), the string is
looked through too.

### PostgreSQL

A script runs as **one transaction**, so a failure leaves nothing behind.

A script with a `CONCURRENTLY` index, reindex or detach, `VACUUM`, `CREATE DATABASE`,
`DROP DATABASE`, `ALTER SYSTEM` or a tablespace statement runs **without** a transaction, one statement at a time, because PostgreSQL
refuses those inside one. If such a script fails halfway, the statements before the failure stay
done and the script is recorded as failed. Make each statement safe to run twice
(`CREATE INDEX CONCURRENTLY IF NOT EXISTS …`), fix the script, and run `liftoff -e test repair`
then `migrate`. Keep such statements in a script of their own.

Waiting for the migration lock never holds a transaction open, so `CREATE INDEX CONCURRENTLY` does
not hang behind LiftOff itself.

### MySQL

MySQL commits DDL (`CREATE`, `ALTER`, `DROP`, `RENAME`, `TRUNCATE`, …) at once, and nothing can
roll it back. So a script with DDL runs **without** a transaction: if it fails halfway, the
statements before the failure stay done and the script is recorded as failed. Fix the database
and the script, run `liftoff -e test repair`, then `migrate`. Keeping one change per script makes
this easy. A script with only data changes (`INSERT`, `UPDATE`, `DELETE`) runs as one
transaction.

The statements of a script go to MySQL together, so a procedure or trigger body with `BEGIN … END`
needs nothing special. A `DELIMITER //` line, as the mysql client takes it, works too.

### Oracle

As on MySQL, Oracle commits DDL at once (creating a procedure or package is DDL too), so a script
with DDL runs without a transaction and a failure part-way is recorded for `repair`. A script
with only data changes runs as one transaction.

Scripts are read as SQL*Plus reads them: a SQL statement ends at `;`, and a PL/SQL block
(`CREATE PROCEDURE`, `CREATE FUNCTION`, `CREATE PACKAGE` and its body, `CREATE TRIGGER`,
`CREATE TYPE`, `BEGIN … END;`, `DECLARE …`) ends at a line with only `/`:

```sql
create table customers (id number primary key, email varchar2(320) not null);

create or replace procedure add_customer(p_email varchar2) is
begin
  insert into customers (id, email) values (customers_seq.nextval, p_email);
end;
/
```

A PL/SQL unit that does not compile fails the script with Oracle's errors (`PLS-00201: identifier
… must be declared`), instead of being left behind invalid.

### SQLite

A script runs as **one transaction**, DDL included, so a failure leaves nothing behind. A script
with `VACUUM` or `PRAGMA foreign_keys` runs without one, as SQLite ignores or refuses those
inside a transaction. Foreign keys are checked on LiftOff's connections.

## Repeatable scripts

`R__name.sql` holds something you would rather redefine in full each time: a view, a function,
a procedure, grants. It runs after the versioned scripts, in name order, whenever its content
changed since it last ran. Write it so it can run again:

```sql
-- SQL Server
CREATE OR ALTER VIEW dbo.customer_totals AS
SELECT c.id, COUNT(o.id) AS orders FROM dbo.customers c LEFT JOIN dbo.orders o ON o.customer_id = c.id GROUP BY c.id;
```

```sql
-- PostgreSQL, MySQL and Oracle
CREATE OR REPLACE VIEW customer_totals AS
SELECT c.id, count(o.id) AS orders FROM customers c LEFT JOIN orders o ON o.customer_id = c.id GROUP BY c.id;
```

```sql
-- SQLite
DROP VIEW IF EXISTS customer_totals;
CREATE VIEW customer_totals AS
SELECT c.id, count(o.id) AS orders FROM customers c LEFT JOIN orders o ON o.customer_id = c.id GROUP BY c.id;
```

`migrate --rerun-repeatables` runs them all again even if they did not change.

## Undo scripts

`U0004__add_phone.sql` reverses `V0004__add_phone.sql`. `generate --undo` writes one with the
migration. `liftoff -e test undo` runs the undo script of the latest applied migration and marks
that migration pending again. Run it again to undo the one before, as long as it has an undo
script.

An undo script cannot bring back data: undoing `ADD COLUMN` drops the column and what was in it.
Use undo on dev and test environments to step back while working; on production, a new
migration that fixes the problem is usually safer.

`liftoff check --undo` proves that the undo scripts work: see
[Do the undo scripts work?](deploying.md#do-the-undo-scripts-work-check---undo)

## Callbacks

A callback is SQL that runs at a moment of a run, every time: grant permissions again after objects
were recreated, recompile what became invalid, refresh statistics, write an audit row. Put it in the
migrations folder, named for the moment:

| file | runs |
| --- | --- |
| `before-migrate.sql` | at the start of `migrate`, before anything else |
| `before-each-script.sql` | before each script `migrate` runs |
| `after-each-script.sql` | after each script `migrate` ran |
| `after-migrate.sql` | at the end of `migrate`, also when nothing was pending |
| `after-migrate-error.sql` | when `migrate` fails; the run still fails with the script's error |
| `before-undo.sql`, `after-undo.sql` | around `undo` |
| `before-clean.sql`, `after-clean.sql` | around `clean` (after it, the schemas are empty) |

Several callbacks for one moment get a description: `after-migrate__grants.sql`,
`after-migrate__stats.sql`. They run in file-name order.

- A callback is not a migration: it has no version, is not in the history table and has no
  checksum, so you can change it at any time.
- Each runs in a transaction of its own (or outside one, as a script would), after the script before
  it committed. A callback that fails stops the run like a failing script.
- What `before-each-script.sql` sets on the session (a role, a `search_path`, a `SET` option) holds for
  the script that follows, and `before-undo.sql` for the undo script. What any other callback sets
  ends with it: see [Session settings](#session-settings).
- Placeholders work, and `-- liftoff:for` limits it to some environments. A scratch database
  rebuilt for a check runs the migrate callbacks too.
- `migrate --dry-run` shows them in the SQL it prints.
- Flyway's file names (`beforeMigrate.sql`, `afterEachMigrate.sql`, `afterMigrate__grants.sql`, …)
  work as well, so the callbacks of a project moved from Flyway run unchanged.

## Session settings

Every script starts with the settings the connection began with. What a script sets for the session
is put back when it ends, so it cannot change what the next script does:

| engine | put back |
| --- | --- |
| PostgreSQL | the role (`SET ROLE`, `SET SESSION AUTHORIZATION`) and every `SET`, such as `search_path` |
| SQL Server | the database (`USE`), `EXECUTE AS`, the `SET` options, language and date format, isolation level, lock timeout. Not `IDENTITY_INSERT`: switch it off in the script |
| MySQL | the database (`USE`) and the session variables, such as `foreign_key_checks` and `sql_mode` |
| Oracle | the current schema and the language settings (NLS). Not other `ALTER SESSION` parameters |
| SQLite | the connection's pragmas, such as `foreign_keys` |

To have a setting in every script, put it in `before-each-script.sql`. Temporary tables stay until
the run ends.

## Baseline scripts

`B0003__baseline.sql` holds the whole schema as of version 3. On an **empty** database,
`migrate` runs the latest baseline script instead of every script up to its version, then
continues with `V0004`. A database that already ran `V0001`–`V0003` skips it. The list of migrations
shows which: **runs first** or **not needed**.

Baseline scripts are written for you:

| command | writes |
| --- | --- |
| `liftoff -e prod adopt` | `B0001` from an existing database |
| `liftoff capture --as-baseline-script` | a baseline script from a database, without recording anything |
| `liftoff squash` | a baseline script from the versioned scripts; the old scripts stay |
| `liftoff rebaseline` | the same, checked to build the same schema, and the old scripts taken out |
| `liftoff rebaseline --restart` | `B0001` holding everything; numbering starts again |

A baseline script with the line `-- liftoff:restart` restarts the numbering: see
[Teams, branches and pipelines](teams-and-pipelines.md#starting-the-numbering-again).

## Writing a script by hand

```sh
liftoff add --description "seed statuses"            # migrations/V0005__seed_statuses.sql, empty
liftoff add --description "seed" --from-file seed.sql
liftoff add --description "grants" --repeatable      # migrations/R__grants.sql
```

Data changes (filling a new column, seeding a lookup table) are hand-written scripts, or lines
added to a generated one before it runs anywhere.

## Scripts for some environments only

Test data, a demo account, a setting only production needs: one line at the top of the script
says where it runs.

```sql
-- liftoff:for test
INSERT INTO customers (id, name) VALUES (1, 'Test customer');
```

The expression is matched against the environment's **name** and its **role** (`dev`, `test`,
`prod`, `scratch`), without case: `-- liftoff:for test` runs on every environment with the role
`test`, and also on one named `test`. Combine words with `and`, `or` (or a comma), `not` and
parentheses:

| line | runs on |
| --- | --- |
| `-- liftoff:for test` | test environments |
| `-- liftoff:for dev, test` | dev and test environments |
| `-- liftoff:for not prod` | everything but production |
| `-- liftoff:for prod and not prod-us` | production environments except the one named `prod-us` |

On the other environments the script is **excluded**: `info` lists it as such, `migrate` passes
over it, and nothing is recorded, so the scripts after it are not out of order. A drift check
rebuilds the scratch database the way the checked environment runs the scripts, so a table
created only on test is not drift there. Works on versioned and repeatable scripts; one
`-- liftoff:for` line per script.

The line is part of the script, so adding it to a script that already ran changes its checksum
([never edit a script that has run](#never-edit-a-script-that-has-run)).

## Conditions

A script can ask something of the database before it runs: a query whose answer must be yes.

```sql
-- liftoff:require SELECT COUNT(*) = 0 FROM orders WHERE customer_id IS NULL
ALTER TABLE orders ALTER COLUMN customer_id SET NOT NULL;
```

The query runs just before the script, on the same connection. The condition holds when the first
column of the first row is true, or a number other than 0. False, 0, `NULL` and no row at all mean it
does not hold. SQL Server and Oracle have no true or false to select: use
`SELECT CASE WHEN … THEN 1 ELSE 0 END`, or a count. A script can have several `-- liftoff:require`
lines; all must hold.

What happens when one does not hold:

| line | then |
| --- | --- |
| `-- liftoff:require-fail stop` (the default) | the run stops before the script, exit 17. The scripts before it stay applied; fix the data and run again |
| `-- liftoff:require-fail skip` | the script is recorded as **skipped** and the run goes on. It does not run later on that database by itself; `migrate --only <version>` runs it when the condition holds |

`migrate --dry-run` shows each condition with whether it holds now. On the scratch
database the queries must work, but they need not hold, since it has no data to ask about; a drift
check leaves out what the environment skipped.

## A time limit

```sql
-- liftoff:timeout 10m
CREATE INDEX ix_orders_placed_at ON orders (placed_at);
```

stops a statement of this script that takes longer (`30s`, `10m`, `2h`, or seconds), and the script
fails like any other failing script. `liftoff --statement-timeout 10m migrate` sets a limit for every
script; a script's own line wins. Without either there is no limit.

What the limit counts depends on the engine: a statement on PostgreSQL and Oracle, the statements
between two `GO` lines on SQL Server, and between two `DELIMITER` lines on MySQL. SQLite has no way to
stop a statement; LiftOff warns and runs without the limit. MySQL and Oracle commit each `ALTER` or
`CREATE` at once, so what ran before the limit stays there.

## Big changes in batches

One `UPDATE` of ten million rows locks them all and fills the log. This script does it 5000 rows at
a time, each in its own transaction, with a pause so others get their turn:

```sql
-- liftoff:batch 5000 pause 2s
UPDATE TOP (5000) dbo.orders SET currency = 'EUR' WHERE currency IS NULL;
```

You write the statement with its own limit, the way your engine does that:

| engine | statement |
| --- | --- |
| SQL Server | `UPDATE TOP (5000) orders SET … WHERE …` |
| MySQL | `UPDATE orders SET … WHERE … LIMIT 5000` |
| Oracle | `UPDATE orders SET … WHERE … AND ROWNUM <= 5000` |
| PostgreSQL, SQLite | `UPDATE orders SET … WHERE id IN (SELECT id FROM orders WHERE … LIMIT 5000)` |

LiftOff repeats it until it changes no more rows. For that to end, a row that is done must not match
again. So the script must be one `UPDATE` or `DELETE` with a `WHERE`, and an `UPDATE` must set a
column that its `WHERE` looks at. Otherwise `migrate` refuses before it runs anything. It works in
versioned scripts only.

If it stops halfway, what is done stays done. After `repair`, the next `migrate` goes on with the
rows that are left.

## Topics

A topic says what a script belongs to: a ticket, a feature, a release.

```sql
-- liftoff:topic JIRA-142, billing
ALTER TABLE invoices ADD COLUMN due_date date;
```

`migrate --topic` runs the pending scripts whose topics match an expression, and nothing else; the
same words as above (`and`, `or`, `not`, parentheses):

```sh
liftoff -e prod migrate --topic JIRA-142
liftoff -e test migrate --topic "billing and not experimental"
liftoff -e prod migrate --topic JIRA-142 --dry-run      # see first what it picks
```

It works like [running one script](deploying.md#running-one-script): older pending scripts it
does not pick stay behind (it says which), and a plain `migrate` then needs `--out-of-order` for
them. Topics show next to the script in `info --output-type json`, the desktop app and VS Code.

## Placeholders

`${name}` in a script is replaced when it runs; see
[Placeholders](configuration.md#placeholders).

## Where the script header comes from

Generated scripts start with a comment saying LiftOff wrote them and from what. It is an
ordinary comment: edit or remove it before the script runs anywhere.
