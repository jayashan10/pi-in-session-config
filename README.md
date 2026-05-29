# pi-in-session-config

An in-session resource manager for [pi](https://github.com/badlogic/pi-mono) that lets you enable and disable **extensions, MCP servers, skills, prompts, and themes** without leaving your current session.

It is basically `pi config`, but available from inside pi.

## Features

- Open a grouped resource manager from inside a session
- Browse package, user, and project resources
- Search resources by name or path
- Toggle resources with the keyboard
- Save changes directly to `settings.json` and `mcp.json`
- Enable or disable individual MCP servers without disabling the whole MCP adapter
- Reload the current session immediately with `Ctrl+R`

## Commands

- `/config` — open the in-session resource manager
- `/resources` — alias for `/config`

## Usage

1. Open pi in interactive mode.
2. Run:

   ```text
   /config
   ```

3. Use the UI:
   - `↑` / `↓` to move
   - type to filter
   - `Space` to enable/disable a resource
   - `Ctrl+R` to apply changes immediately by reloading the session
   - `Esc` to close

Changes are saved immediately to your pi settings. Reloading is separate so you can batch multiple changes before applying them.

## Install

```bash
pi install git:github.com/jayashan10/pi-in-session-config
```

Then reload pi:

```text
/reload
```

## How it works

This extension uses pi's public extension APIs plus the package/settings manager primitives to:

- inspect resolved resources for the current session
- group them by source and type
- write exact `+path` / `-path` filters back to settings
- reload the session when requested

## Notes

- This is intended for **interactive sessions**.
- It does not install or remove packages; it manages which discovered resources are active.
- Resource changes are written to the appropriate user/project settings scope based on the selected item.
- MCP toggles are stored by moving server definitions between `mcpServers` and `disabledMcpServers` in direct Pi/shared MCP config files, so they can be re-enabled later.

## License

MIT
