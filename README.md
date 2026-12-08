# dev-server

A minimal Claude Code mod that runs your project's dev server for you.

- **Band above the prompt**: `○ dev npm run dev [Start]`, then `● dev http://localhost:5173 [Restart] [Stop]`. It only shows in projects that have a dev command.
- **`/dev`** starts it (or shows its URL); `/dev stop`, `/dev restart`, `/dev logs`.
- **Claude's tools**: `mcp__dev-server__start`, `mcp__dev-server__stop`, `mcp__dev-server__logs`, so Claude starts the server itself and reads build errors from its output instead of running it through Bash.

The command comes from `.claude/launch.json` (the first configuration with a `runtimeExecutable`, the same file the desktop app's preview uses), else the `dev` script in `package.json`, run with pnpm, bun, yarn or npm by the lockfile. The URL is read from the server's output (or, with a launch.json `port`, from the port answering).

The server lives with the session: closing the session stops it, together with every process below it (`taskkill /T` on Windows, a walk with `pgrep -P` elsewhere).

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install dev-server --marketplace slepyorol123-sketch/dev-server
```

Answer `y` to add the marketplace, then pick a scope (user: every session).

From a shell:

```
claude plugin install dev-server --marketplace slepyorol123-sketch/dev-server
```

In the desktop app, where `/plugin` does not run: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `slepyorol123-sketch/dev-server`, then **Add plugin**.

Built on Claude Code's function-hooks mod API (early access); tested on Claude Code 2.1.335 on Windows.
