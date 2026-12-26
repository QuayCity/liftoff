# Troubleshooting

Every error names what went wrong and, where there is one, the command that fixes it. This page
collects the common ones. Add `--output-type json` to any command to get the error's code and
exit code in a form a script can read.

## Exit codes

| exit | means |
| --- | --- |
| 0 | it worked |
| 1 | a database, file or git error |
| 2 | wrong usage or configuration |
| 10 | could not connect |
| 11 | a migration script failed |
| 12 | refused: validation failed, the database differs from the baseline script, a script is numbered before the base branch, or the schema model does not build |
| 13 | drift found |
| 14 | the schema model has changes no migration makes |
| 15 | a rule at error severity fired on a script: fix the script, or allow the finding with a reason (see [Rules](rules.md#allowing-a-finding)) |
| 16 | another run holds the lock on the database, and `--lock-timeout` ran out; or it took the lock over during this run |
| 17 | a script's condition does not hold: fix the data it asks about and run again (see [Conditions](scripts.md#conditions)) |
| 18 | an undo script does not work: `check --undo` says what it left behind or could not do |
| 19 | a unit test failed (`test`; see [Unit tests](tests.md)) |
| 20 | a unit test could not run, or something the tests need is missing: `liftoff test --check` says what |

## Project and settings

**`no liftoff.toml in …; run liftoff init first`** (exit 2)
You are not in the project folder. `cd` into it, or add `-C <folder>`.

**`pick an environment with --environment; configured: …`**
The command works on one database; add `-e <name>`.

**`no environment with role 'scratch'; add one or name it explicitly`**
`diff`, `generate`, `check`, `adopt` and others need a scratch database. `liftoff create-scratch`
makes one next to the dev database. See [Concepts](concepts.md#the-scratch-database).

**`two scripts share version 0005: …`**
Two files have the same number, usually after a merge. Renumber one of them by renaming it (if it
has not run anywhere), or with `liftoff renumber --after origin/main` on its branch.

**`… uses placeholders with no value: owner`** (exit 2)
Give `owner` a value for this environment in `liftoff.toml`, or `--placeholder owner=…`. See
[Placeholders](configuration.md#placeholders).

## Connecting

**`could not connect to 'test': environment variable SHOP_TEST_PASSWORD is not set`** (exit 10)
The environment's password (or URL, or user) is `${env.SHOP_TEST_PASSWORD}`. Set the variable in
the shell you run LiftOff from. Apps started from the Start menu or Dock do not see variables set
in a terminal: start them from that terminal, or set the variable for your user account.

**`Login failed for user …`** / **`password authentication failed`** (exit 10)
The user or password is wrong. To change a password saved in the keychain, edit the environment in
the desktop app or the VS Code settings tab and type it again.

**`connect ECONNREFUSED`, or a timeout** (exit 10)
Nothing answers at that server and port. Check the server is running, the port (by default
PostgreSQL 5432, SQL Server 1433, MySQL 3306, Oracle 1521), and the firewall. A SQL Server named instance (`server\INSTANCE`)
needs the SQL Server Browser service running, or give the instance's port instead.

**`could not connect …; trying again, for 58 s more`** (a warning)
The server answered that it is not ready: an Azure SQL database that wakes up, a failover, a server that
is starting or has no free connection. LiftOff keeps trying for 60 seconds. `--connect-timeout 180`
tries longer, `--connect-timeout 0` only once. A wrong password or address is never tried again.

**`self-signed certificate` / `unable to verify the first certificate`** (SQL Server)
The server's certificate is not trusted by this computer. For a real server, install its CA
certificate. For a server you know, such as a local container, add `trustServerCertificate=true`
to the URL (in the apps: **Trust the server certificate**).

**Windows: SQL Server in a container stopped answering after a restart**
Windows can reserve a range of ports at boot, and a container's port may fall in it. List the
ranges with `netsh interface ipv4 show excludedportrange protocol=tcp` and map the container to a
port outside them.

### Microsoft Entra ID

**`ActiveDirectoryDefault`: no account is available**
Sign in first: `az login`, or the Azure sign-in in VS Code, or set the `AZURE_CLIENT_ID`,
`AZURE_TENANT_ID` and `AZURE_CLIENT_SECRET` variables.

**`Login failed for user '<token-identified principal>'`**
You signed in, but the account is not a user in that database:
`CREATE USER [you@example.com] FROM EXTERNAL PROVIDER;`, then give it a role.

**`authentication=ActiveDirectoryPassword is not supported`**
Use `ActiveDirectoryInteractive` (a browser, with MFA) or `ActiveDirectoryDefault` instead. See
[Connections](configuration.md#sql-server-with-microsoft-entra-id-azure-sql).

**`ActiveDirectoryServicePrincipal needs tenantId=… in the URL`**
Add `;tenantId=<directory id>` to the URL; the user is the application (client) ID and the password
the client secret.

## Deploying

**`'prod' already has tables but no migration history. Baseline it first …`** (exit 12)
The database existed before LiftOff. See [Existing databases](existing-databases.md): usually
`liftoff -e prod adopt` in a project without scripts.

**`'qa' has objects that differ from B0001__….sql`** (exit 12)
The database is not quite what the baseline script builds. Fix the listed objects, or record it
anyway with `migrate --accept-differences` (the differences show up as drift). See
[Existing databases](existing-databases.md#the-other-environments).

**`V0002__orders.sql changed after it was applied (checksum mismatch)`** (exit 12)
Someone edited a script that already ran. Undo the edit (`git checkout -- migrations/V0002__orders.sql`)
and put the change in a new script. If the edit is harmless and should stay:
`liftoff -e <env> repair` on every environment that ran it.

**`V0005__a.sql is older than the latest applied version; use --out-of-order to run it`** (exit 12)
A script with a lower number arrived after a higher one ran (a merge, or `--only`). Run it with
`migrate --out-of-order`, or renumber it if it has not run anywhere.

**`not run, as the name is not a migration's: V3_typo.sql`** (a warning)
The SQL file is in the migrations folder, but its name is neither a script's nor a callback's, so it
never runs. Rename it (`V0003__typo.sql`: a capital V, two underscores), or move it elsewhere.

**`V0004__broken.sql failed; rolled back`** (exit 11)
The script has an error; the message has the database's error number and line. The transaction
was rolled back, so nothing is recorded: fix the script and run `migrate` again. A script that ran
outside a transaction (on PostgreSQL one with `CONCURRENTLY` and the like; on MySQL and Oracle any
script with DDL), or that has a `COMMIT` of its own, is recorded as failed instead: undo what it did, fix it, then run
`liftoff -e <env> repair` before `migrate`. See [Transactions](scripts.md#transactions).

**`V0004__index.sql was started and never finished`** (exit 12)
The run was stopped in the middle of a script that does not run as one transaction, or it is still busy.
Check that no other run is going on (`liftoff -e <env> activity`). See which statements of the script
are in the database, undo them or take them out of the script, then run `liftoff -e <env> repair` and
`migrate`.

**`not run, since … does not understand these lines`** (exit 12)
The script has lines for a client program. See
[Commands of psql, sqlcmd and SQL*Plus](scripts.md#commands-of-psql-sqlcmd-and-sqlplus).

**`saved with a byte order mark: V0003__view.sql`** (a warning)
The file runs, but save it as UTF-8 without signature: see [How files are saved](scripts.md#how-files-are-saved).

**`gave up after waiting 60 s: another run holds the lock on this database`** (exit 16)
Another `migrate`, `undo` or `repair` is busy on the same database, and `--lock-timeout` limits the
wait. The message names who holds it where the database can tell. Try again when that run is done; on
PostgreSQL, SQL Server and MySQL, ending its session gives the lock back.

**`stopped before V0005__a.sql: the lock on this database ran out, and another run may have started`** (exit 16)
On SQLite, and on PostgreSQL with `lock = "table"`, the lock lasts 2 minutes and is renewed during the
run. That failed (a computer that slept, a network that dropped), so the run stopped between two
scripts. The scripts before it are done; run `migrate` again.

**`before-migrate.sql changes session settings, which hold for that file only`** (a warning)
Move them to `before-each-script.sql`: see [Session settings](scripts.md#session-settings).

**`The connection to db.example.com is not encrypted: the server offers no TLS`** (a warning)
Without `sslmode` in the URL, LiftOff encrypts when the server can, and connects anyway when it cannot.
Add `sslmode=require` to refuse that, or `sslmode=disable` when it is meant to be so.

**`… has compile errors: line 3, column 5: PLS-00201 …`** (Oracle, exit 11)
A procedure, function, package or trigger in the script does not compile. Oracle created it
anyway, marked invalid; fix the script and run `repair`, then `migrate`, which replaces it.

**`The saved password is for db.example.com:5432/shop, so it was not used`** (exit 10)
The environment's URL names another server or database than the one the password was entered for.
Check that the change is right (`git log -p liftoff.toml`), then enter the password again.

**`could not connect … ECONNREFUSED … 5432` for a MySQL, Oracle or SQLite URL**
The URL is read as PostgreSQL when it starts with none of `mysql://`, `oracle://`,
`jdbc:oracle:` or `sqlite:`. Check the start of the URL.

**`drift found on 'prod'`** (exit 13, from `check`)
The database was changed outside the scripts. See [When there is drift](deploying.md#when-there-is-drift).

**`clean is turned off for 'prod'`** (exit 2)
Good. `clean` only erases scratch databases and environments with `allow_clean = true`.

## Writing migrations

**`generate` wrote a drop and an add where I renamed something**
LiftOff does not detect renames. Write the rename by hand (`sp_rename` on SQL Server, `ALTER …
RENAME` on the other engines) in the script, in place of the drop and the add.

**`diff` lists objects I do not manage** (another tool's tables, a staging schema)
Leave them out with [filters](configuration.md#filters), or remove the schema from `schemas`.

**`not compared: …` in the output**
The databases have objects LiftOff does not compare yet. Handle those with hand-written scripts.
See [What is compared](generating.md#what-is-compared).

**`liftoff -e dev migrate` fails because dev already has the table**
The script was written from dev (or from a model pulled from dev), so dev has the change but its
history does not. Record it: `liftoff -e dev mark-applied V0005__….sql`, or **Mark as applied…**
in the apps; generate with `--record-on-dev` next time. Since 0.2.0 the apps check and record a
script on dev when they write it, and then also older ones dev still lists, if dev has them.

## Command line

**PowerShell splits an argument at the colon**
Quote Flyway-style arguments with a colon, and anything with `;` or `$`:
`"-locations=filesystem:sql"`, `"sqlserver://host;databaseName=x"`.

**Reporting a problem**
Include the command, its output with `--output-type json`, and `liftoff --version`. Never include
passwords: LiftOff's own output never prints them.
