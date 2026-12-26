# Coding assistants (MCP)

`liftoff mcp` offers the checks of a project to a coding assistant that speaks the Model Context
Protocol. The assistant can then see what a migration would do before it proposes one, instead of
guessing.

Add it to the assistant's settings. Most of them take something like this:

```json
{
  "mcpServers": {
    "liftoff": { "command": "liftoff", "args": ["-C", "/path/to/project", "mcp"] }
  }
}
```

| tool | what |
| --- | --- |
| `project` | the engine, the scripts folder, the environments and their roles |
| `info`, `validate` | what ran on an environment and what waits |
| `lint` | the [rules](rules.md) on the scripts |
| `check` | what a deploy would do: drift, changes, SQL, rules |
| `diff` | the changes that no script makes yet |
| `generate` | writes the next migration script, for you to review |
| `test` | runs the [unit tests](tests.md), without the .NET projects |

What it cannot do:

- **Change a database**, other than erasing and rebuilding your scratch database, and recording a
  script as applied on dev. There is no tool for `migrate`, `undo`, `repair` or `clean`: a person
  deploys.
- **See a connection.** URLs, server names and passwords are taken out of every answer. The names
  of environments, tables and columns are not, and neither is the SQL of your scripts.

`liftoff mcp` itself talks to your databases only. What the assistant does with the answers is up
to the assistant: if table names may not leave your company, do not connect one that runs
elsewhere.
