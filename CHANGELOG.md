# Changes

Every release has a section here, `## <version>`, written before it is tagged: the release
workflow publishes that section as the release notes (the desktop app shows them under About and
What's new) and refuses a tag without one. Keep each list item on one line, and use only
headings, list items and bold: the app shows nothing else.

## 0.10.2

### New

- The list of migrations shows baseline scripts, in the command line, the desktop app and VS Code: "runs first" on a database without history, "not needed" on a database that did not start from it. Until now they only showed after they were recorded.

### Fixed

- The overview shows the version of a database that has only been marked with a baseline; it said "empty".

## 0.10.1

### Fixed
- **Moving a Flyway Desktop project works**: the wizard stopped with "Cannot convert object to primitive value" when the settings had static data tables.
- Moving from Flyway also reads your own settings in flyway.user.toml, so your development database is filled in. It stays in your own file, which is not shared.
- Passwords that Flyway keeps in a secret store of its own are asked for. Before, LiftOff looked for an environment variable that does not exist.
- **Every schema comes along** when you move from another tool: the ones the scripts make, and with a new start every schema the database uses. Before, only the default one was compared, without a word about the others.
- Moving from Flyway on PostgreSQL: tables without a schema in the script go to the default schema of the old project again, not to public.
- The first migrate on an empty database makes all schemas in liftoff.toml, not only the first one (PostgreSQL and SQL Server).
- A script with a plain CREATE SCHEMA can be built on the scratch database again and again.
- before-each-script and after-each-script also run around the baseline script on an empty database.
- MySQL: triggers as mysqldump writes them were skipped without a message. They are now made.
- adopt says which schemas of the database it leaves out.

### New
- Example projects of every tool you can move from, with their databases, in examples/moving on GitHub. Each release is tested with all of them.

## 0.10.0

### New
- **A wizard to move from another tool**, in the desktop app (Move to LiftOff…) and VS Code (Move from Another Tool): choose the old project and a new folder, see every old script next to the new one and what does not carry over, check the result against your databases, and only then make the project. The old project is only read.
- **Keep your scripts from Flyway, Liquibase (changelogs in SQL), Atlas, DbUp, golang-migrate and dbmate**, with the record of what ran on each database, so nothing runs twice. Every other tool gets a new start: one script with everything a database has now.
- **LiftOff proves it first**: it builds the scripts on a scratch database and compares that with your database. A database that differs is only recorded when you say so.
- **A new project gets its own folder**: the wizard and New Project look in the folder you choose, and warn when another project, another tool or other files are there.
- **The same on the command line**: liftoff import, liftoff import-history, and liftoff init --check.
- **Flyway's history can be copied on every database**, not only on PostgreSQL.

### Changed
- **Opening a Flyway folder in the desktop app now offers the wizard**, which makes the project in a new folder. To convert the settings in the same folder, use liftoff init --from-flyway. In VS Code, Import Flyway Project is replaced by Move from Another Tool.

### Fixed
- **Oracle: a run that was refused before it ran a script** is now in the activity as well.

## 0.9.0

### New
- **Unit tests for your database**: put them in the tests folder and run liftoff test. It builds the scratch database from your scripts and runs tSQLt, plain SQL, pgTAP, utPLSQL and .NET tests on it, with JUnit and HTML results. liftoff test --check says whether they can run here, and --new writes an example. Exit code 19 is a failed test, 20 one that could not run.
- **tSQLt in particular**: LiftOff installs it on the scratch database from the script in your project, checks CLR and the rights it needs, can prepare the server, and accepts files with one test each. It never ends up in a migration or a comparison.
- **A Tests screen in the desktop app, and your tests in the Testing view of VS Code.**
- **Pipelines run the tests on pull requests**: liftoff ci adds them when the project has any. Write the file again to get this (liftoff ci --write --force).
- **Groups of environments**: name the databases of all your customers once ([groups.customers]) and migrate, check, validate or list them together, with --parallel and --continue-on-error. A group is one row in the desktop app and VS Code.
- **Passwords from a vault**: password_command runs a command that prints the password, for Azure Key Vault, AWS Secrets Manager, HashiCorp Vault and others. Only from your own settings, never from the project's.
- **Big updates in batches**: -- liftoff:batch 5000 pause 2s repeats an UPDATE or DELETE until no rows are left, each time in its own transaction.
- **Rules that know how big a table is**: min_rows on a rule leaves small tables alone, and check says how many rows a table has.
- **liftoff mcp**: the checks of a project as tools for a coding assistant. It cannot deploy, and never sees a connection.
- **A warning for files with a byte order mark or in UTF-16**, as SQL Server Management Studio can save them: they run, but other tools may not read them. Saving them as UTF-8 without signature is safe, also after they ran. The rule file-encoding turns it off.
- **A clear message for lines meant for psql, sqlcmd or SQL*Plus** (\i, :setvar, EXEC and so on): migrate names each line and what to write instead, before it runs anything. Also a lint rule, client-command.
- **PostgreSQL: COPY … FROM stdin with its rows**, as pg_dump writes it, now runs.
- **Oracle: SET, PROMPT, REM, SHOW and SPOOL lines** of SQL*Plus are skipped.
- **LiftOff waits for a server that is not ready yet**: an Azure SQL database that wakes up, a failover, a server that is starting. It tries for 60 seconds; --connect-timeout changes that.
- **The supported database versions, and what stays the same between versions of LiftOff**, are written down in the guide. The oldest and newest versions are tested every week, and so is going on with a database that an earlier release deployed.

### Fixed
- **SQL Server: GO after a name with an apostrophe**, such as [test it's right], was not seen, so the script failed with "Incorrect syntax near GO".
- **A run that was stopped in the middle of a script left no trace** when the script does not run as one transaction (on MySQL and Oracle any script that changes tables). The next run then ran it again. Now it is in the history as started and not finished, and migrate asks you to check first.
- **After repair of a first script that failed, migrate refused** because the database had tables and no history.
- **MySQL 9: comparing data** failed, since that version has no MD5 function. Saved data comparisons of earlier versions must be made again.

## 0.8.0

### New
- **Reference data**: name the tables whose rows belong to the schema ([[reference_data]] in liftoff.toml), such as countries or status codes. Their rows are in the schema model, in generated migrations and their undo, in the drift check and in every comparison.
- **Conditions on a script**: -- liftoff:require with a query that must hold before the script runs. If it does not, the run stops (exit code 17), or the script is skipped with -- liftoff:require-fail skip.
- **A time limit**: -- liftoff:timeout 10m in a script, or --statement-timeout for every script, stops a statement that takes too long.
- **Out of drift in one step**: check --drift --keep writes the change as the next migration and records it where it already is; --fix-scripts also writes the script that reverts it. Both are buttons in the desktop app and VS Code.
- **check --undo proves that the undo scripts work**: each script is run on the scratch database, undone, compared and run again. A failure exits with code 18. Also in the desktop app, and in pull requests with liftoff ci --test-undo.
- **Pipelines for GitLab CI and Jenkins**: liftoff ci --platform gitlab or jenkins, and in the desktop app.
- **Rules for changes that block a busy table**: blocking-index and constraint-scan on PostgreSQL (warnings), offline-index on SQL Server (off until you turn it on).
- **Tested on Azure SQL Database**: the SQL Server tests now also run on Microsoft's Azure SQL engine.

### Changed
- **Pipelines install LiftOff without sudo where there is none**, so the same line works in a container.

### Fixed
- **SQL Server: a run whose connection was lost ended without an error.** When the server ended the connection during a script (a failover, a restart, a killed session), LiftOff stopped silently with exit code 0, so a pipeline carried on. It now reports the failure. On every engine, a command that stops before it is finished can no longer exit with 0.
- **SQL Server: files saved with a byte order mark** (as SQL Server Management Studio and Visual Studio do) failed with "Incorrect syntax". They run now, and so do UTF-16 files, on every engine.
- **PostgreSQL: deploying with a user that only has rights on the schema** failed with "permission denied for database".

## 0.7.1

### Security
- **You can check what you download**: a release now has a SHA256SUMS file and signed build records (gh attestation verify), and cannot be changed once it is published.
- **Pipelines written by liftoff ci install a fixed version of LiftOff and check it**, instead of whatever is the latest. Their GitHub token can only read, except in the jobs that need more. Write the file again to get this (liftoff ci --write --force).
- **VS Code: liftoff.cliPath is now a setting of your computer.** A project's own settings can no longer choose which program runs. If you had it in a workspace, move it to your user settings.
- **Updated packages** with security fixes, in the command-line program and in the tools that build the apps.

### Fixed
- **Projects with thousands of scripts are much faster**: working out the states of 8,000 scripts took over 6 seconds, and now takes less than a tenth of one.

## 0.7.0

### Changed
- **Session settings no longer carry over from one script to the next.** What a script sets (a role, search_path, SET options, USE, foreign_key_checks, a pragma) is put back when it ends. Put settings every script needs in before-each-script.sql; LiftOff warns when before-migrate.sql has them.

### New
- **--lock-timeout SECONDS** stops waiting for another run on the same database, with exit code 16. Without it, LiftOff waits as before.
- **LiftOff says who holds the lock** while it waits: the user, the machine and since when, where the database can tell.
- **A warning when a connection to another computer is not encrypted**, on PostgreSQL and MySQL, also when you test a connection in the desktop app and VS Code. Set sslmode in the URL to require it, or to disable it.

### Fixed
- **Saving settings keeps the comments and layout of liftoff.toml and liftoff.user.toml**, and an interrupted save no longer leaves half a file.
- **A run stops before its next script when it lost its lock** (SQLite, and PostgreSQL with lock = "table"), and warns when the lock cannot be renewed.
- **A comment, a text or a column name such as vacuumed_at no longer makes a script run without a transaction**: only the statements themselves count.
- **PostgreSQL scripts that run outside a transaction** are no longer split inside an escaped quote, a nested comment, a rule or a BEGIN ATOMIC body.

## 0.6.2

### Security
- **A saved password is only used for the server and database it was entered for.** When an environment's URL changes to another one, LiftOff asks for the password again. A password the keychain already holds is tied to the server it is first used for.
- **A password written in a connection URL no longer ends up in liftoff.toml**: saving the environment takes it out of the URL and stores it like a typed one, in the keychain or liftoff.user.toml.
- **Updated database drivers** for MySQL and SQL Server, with security fixes.

### New
- **A warning for SQL files that never run**: migrate, info, validate, the desktop app and VS Code name the files in the migrations folder that are neither a script nor a callback, such as V3_typo.sql.
- **A new rule, own-transaction**, warns about COMMIT and ROLLBACK in a script that LiftOff already runs in a transaction.

### Fixed
- **A script with a COMMIT of its own that then fails is recorded as failed**, so repair applies. LiftOff said it was rolled back, while the part it had committed stayed.
- **A script that fails with its own transaction still open** is now recorded as failed too, and you see the script's own error.
- **undo works again where a script is left out by liftoff:for**: it refused with an out-of-order message.

## 0.6.1

### New
- **Callbacks: SQL files that run around migrate, undo and clean.** Put before-migrate.sql, after-each-script.sql, after-migrate-error.sql, before-clean.sql and the like in the migrations folder; each runs in its own transaction and leaves no row in the history. Placeholders and -- liftoff:for work in them, and Flyway's names (beforeMigrate, afterEachMigrate and so on) are read too.
- **Flyway import keeps your SQL callback files**: they now run as they are. Java callbacks are still not supported, and the import says so.
- **check warns when a deploy would change drifted objects**: the pending changes mark them (drifted!), and the report has a section for them, as the deploy would overwrite a change someone made by hand.
- **Rule findings in GitHub code scanning**: lint and check take --sarif FILE, and pipelines written by liftoff ci upload it, so findings show on the pull request's lines. Findings you allowed show as suppressed.
- **A new rule, column-type-change**, warns when a script changes a column's type, as values that do not fit fail the script or are cut. It reads each engine's words: ALTER COLUMN, MODIFY and CHANGE.

### Fixed
- **Screen readers read the same names as the buttons and rows show** on the Environments and Changes screens.

### Also
- **The desktop app runs on Electron 45**, and the libraries LiftOff uses are updated.

## 0.5.1

### New
- **LiftOff has a new home: github.com/QuayCity/liftoff.** Releases, the documentation and the issues are there from now on, and the desktop app looks for its updates there.
- **The documentation covers every engine**: connections, how a failed script behaves, what is compared and the schema model files for PostgreSQL, SQL Server, MySQL, Oracle and SQLite.
- **New screenshots** of the current screens in the README and the desktop app guide.

### Good to know
- **A desktop app from before 0.5.1 does not find this update by itself**: it still asks the old address. Download LiftOff-Setup-0.5.1.exe (Windows) or the AppImage (Linux) once from the new Releases page; it updates itself from then on.
- **Pipelines written by liftoff ci** download LiftOff from the old address. Run liftoff ci again with --write, or change the address in the workflow to github.com/QuayCity/liftoff.

## 0.5.0

### New
- **MySQL.** Everything LiftOff does now works on MySQL too: migrations, Compare, writing migrations from your dev database, drift checks, the schema model and data compare. Amazon RDS and Aurora MySQL, Azure Database for MySQL and Google Cloud SQL for MySQL work the same way.
- **Oracle.** The same for Oracle, with nothing extra to install: scripts are read the way SQL*Plus reads them, and a procedure or package that does not compile stops the script with Oracle's errors.
- **SQLite.** The same for SQLite database files, with nothing to install or start. A migration that changes a table in a way SQLite cannot alter rebuilds the table and keeps its rows.
- **Each project tab shows its database**: PG, MS, MY, OR or LT.
- **The connection dialog fits the engine**: a service name for Oracle, a database file for SQLite, and the encryption choices each engine offers.

### Good to know
- **MySQL and Oracle commit changes to tables at once**, so a script that fails part-way cannot be rolled back: the history marks it failed, and repair clears it once the script and the database are fixed. Scripts that only change data still run in one transaction.
- **MySQL and Oracle projects manage one database or schema each**: the database the connection names (MySQL) or the schema of the user it signs in as (Oracle), so dev, test and prod may have different names.
- **Data compare on Oracle leaves CLOB and BLOB columns out.**

## 0.4.2

### New
- **All of LiftOff inside VS Code.** Open LiftOff (the rocket on the status bar, or the command palette) shows every screen of the desktop app in an editor tab: Overview, Changes, Environments, Compare, Scripts, Rules, Commit, History, Pipelines and Project settings. You no longer need to leave your editor.
- **The workspace's projects open by themselves** in VS Code, one tab each, and the panel follows VS Code's light or dark theme and uses its own file pickers and questions.
- **Each project tab shows its database**: PG for PostgreSQL, MS for SQL Server.
- **Drag project tabs into the order you like**, or move the tab in focus with Alt+Left and Alt+Right. The desktop app remembers the order.

## 0.4.1

### New
- **Project settings and App settings are apart.** The gear at the foot of the sidebar opens Project settings: only this project's own settings, kept in its liftoff.toml. The new gear in the title bar and on the start page opens App settings, for LiftOff itself on this computer, such as how it updates; it is there with no project open too.

### Also new since 0.3.0 (from 0.4.0)
- **Several projects open at once**, one tab each in the title bar: + opens another, × closes one. Each project keeps its own screen, comparisons and unsaved edits while you work in another.
- **The open projects come back** when LiftOff starts again, after an update too, each on the screen it was on.
- **Restart to update asks first** when Settings or Rules has unsaved changes, as the restart would lose them.
- **Azure DevOps pipelines**: liftoff ci --platform azure writes azure-pipelines.yml, and the Pipelines screen has Runs on: GitHub Actions or Azure DevOps.
- **A new colour scheme, Sky**: cool greys and the sky blue from the logo, in light and dark.
- **The theme button opens a menu** with Same as the system, Light and Dark, instead of cycling through them one click at a time.

## 0.4.0

- **Several projects open at once**, one tab each in the title bar: + opens another, × closes one. Each project keeps its own screen, comparisons and unsaved edits while you work in another.
- **The open projects come back** when LiftOff starts again, after an update too, each on the screen it was on.
- **Restart to update asks first** when Settings or Rules has unsaved changes, as the restart would lose them.
- **Settings** moved from the title bar to the foot of the sidebar.
- **Azure DevOps pipelines**: liftoff ci --platform azure writes azure-pipelines.yml, and the Pipelines screen has Runs on: GitHub Actions or Azure DevOps.
- **A new colour scheme, Sky**: cool greys and the sky blue from the logo, in light and dark.
- **The theme button opens a menu** with Same as the system, Light and Dark.
