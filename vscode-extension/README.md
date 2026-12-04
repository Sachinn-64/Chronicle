# Chronicle Sessions

Browse and resume your Claude Code and Codex sessions from VS Code.

This extension is a front end for the [Chronicle](https://github.com/Sachinn-64/Chronicle) CLI. It runs the `chronicle` command and shows what it reports. Everything stays on your machine.

## Requirements

- The Chronicle CLI: `npm install -g chronicle-dev`
- Node.js 20 or later
- An initialised Chronicle (`chronicle init`). The view offers a button for this.

## Features

- A Chronicle view in the activity bar. Sessions are grouped by project, newest first.
- Each session shows its agent, branch and last activity. The icon shows its status: running, interrupted, paused, completed or unknown.
- Resume a session in a new terminal. This runs `chronicle resume <id>` in the session's directory.
- Fork a session to branch the conversation into a new one.
- Copy the shell command that resumes a session.
- Open a session's details: status, current repository state and history.
- A status bar item with the number of running and interrupted sessions.

A session that is already running cannot be resumed a second time. The extension offers to fork it instead, as the CLI does.

## Settings

| Setting | Default | Description |
|---|---|---|
| `chronicle.path` | `chronicle` | Path to the `chronicle` executable. |
| `chronicle.currentWorkspaceOnly` | `false` | Only show projects inside the open workspace folders. The filter button in the view toggles it. |
| `chronicle.refreshInterval` | `30` | Seconds between automatic refreshes. `0` turns them off. |

The view also refreshes when the VS Code window gains focus.

## Troubleshooting

If the view says the command was not found, VS Code cannot see `chronicle` on its `PATH`. Run `which chronicle` in a terminal and put the result in `chronicle.path`.

Errors from the CLI are written to the Chronicle output channel.

## License

MIT
