# Versions and compatibility

## Databases LiftOff supports

| engine | oldest | newest tested |
| --- | --- | --- |
| PostgreSQL | 14 | 19 |
| SQL Server | 2019 | 2025, and Azure SQL Database |
| MySQL | 8.0 | 9 |
| Oracle Database | 21c | 23ai |
| SQLite | the version inside LiftOff | |

Every change to LiftOff is tested on one version of each engine; the oldest and the newest are
tested every week and before a release. Older versions may work, but nobody checks.

## What stays the same

From version 1.0 on, these do not change in a way that breaks your project or pipeline until the
next major version (2.0):

- **commands and options**, and what they do;
- **[exit codes](deploying.md#exit-codes)**: a number keeps its meaning. New ones may be added, so
  treat every exit code other than 0 as a failure;
- **`--output-type json`**: fields keep their name and meaning. New fields may be added, so ignore
  those you do not know. Error codes (`LIFTOFF_…`) stay; the text of messages may change;
- **`liftoff.toml`** and `liftoff.user.toml`: a file that works keeps working;
- **file names and marks**: `V`, `R`, `U` and `B` scripts, callbacks, and the `-- liftoff:` lines;
- **the history table**: its columns and the checksums. A newer LiftOff goes on with a database that
  an older one deployed. The tests do that with the released programs.

Before 1.0, a 0.x version may change these. The release notes then say so.

**When something has to go**, LiftOff first warns about it for at least one minor version, saying
what to use instead, and removes it in the next major version.

**A new rule** (`lint`) can report something in a script that was fine before. New rules may come in
any version; [settings](rules.md#settings-rules-in-liftofftoml) turn one off.

## Updating

Everyone who works on a project, and its pipeline, should use the same version. `liftoff ci` writes
the version into the pipeline file, so a new release does not change a pipeline until you do.

Fixes are made in the latest release only; see [Security](../../SECURITY.md).
