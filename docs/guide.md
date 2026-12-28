# WorkSpaceAgent guide

[Overview](../README.md) · [Tiếng Việt](guide.vi.md) · [Quick start](#quick-start) · [First project](#first-project) · [Shortcuts](#shortcuts) · [Troubleshooting](#troubleshooting)

Run coding assistants side by side on your desktop. Give one agent a task in a separate Git worktree, keep another in the main checkout for review, and see which terminal needs your input across all open projects.

![WorkSpaceAgent Code view with five terminal panes, a workspace tree and a shared prompt bar](images/code-grid.png)

*Demo workspace with simulated terminal output. [Watch the 46-second introduction](https://github.com/Mieruko/WorkSpaceAgent-Releases/releases/download/v0.1.0/workspaceagent_3d_46s.mp4).*

## Which version should I use?

| What you want | Where to start |
| --- | --- |
| Windows x64 installer | Download [WorkSpaceAgent 0.1.5](https://github.com/Mieruko/WorkSpaceAgent-Releases/releases/tag/v0.1.5). The app and installer are unsigned. Verify the SHA-256 on the release page before installing. |
| A local build on Windows, macOS or Linux | Follow the steps below to run the app from source. |
| A first look without a model account | Open a folder in **Code** and launch **Shell**. |

WorkSpaceAgent uses your installed command-line tools and their accounts. Your provider handles authentication, usage limits and billing.

## Quick start

Use **Node.js 22.12 or newer** with npm, Git and a desktop session. For isolated tasks, use Git **2.38 or newer**, a checked-out branch with at least one commit, and a configured Git name and email.

```sh
git clone https://github.com/Mieruko/WorkSpaceAgent.git
cd WorkSpaceAgent
npm ci --include=optional
npm run dev
```

Install dependencies on the operating system and CPU you will use. The optional packages include platform-specific terminal components. Keep this terminal open while developing.

1. In **Workspaces**, click **+** and pick a project folder.
2. In **Code**, select **Shell**, set other counts to zero and click **Launch**. Run `node --version` in the new pane to check the terminal.
3. For an AI assistant, install its CLI and sign in through that CLI. Use **Refresh CLIs** if you just installed it. Restart WorkSpaceAgent after changing `PATH`.
4. Select the assistant and launch a pane. Complete any sign-in, folder trust or permission prompts yourself.

If you already run the packaged app, use a separate profile for development. In PowerShell, replace the last command above with these two lines.

```powershell
$env:WSA_USER_DATA = (New-Item -ItemType Directory -Force -Path (Join-Path $env:TEMP 'wsa-dev')).FullName
npm run dev
```

On macOS or Linux, use `WSA_USER_DATA="$(mktemp -d)" npm run dev`. This separates app state. Project files, CLI home directories and external accounts can still be shared.

## First project

The [reading-time example](../examples/reading-time) is a small Node.js project with two passing tests and one deliberate edge case. An empty article currently takes one minute to read. The goal is to make it take zero.

**Prepare the folder.** Copy `examples/reading-time` to a new directory outside this checkout. Open a terminal in the copy and run the following commands.

```sh
git init -b main
git add reading-time.mjs reading-time.test.mjs
git commit -m "Start the reading-time example"
node --test
```

**Create a task.** Open the copy as a workspace. Launch a Claude Code, Codex or Antigravity pane. Open **Tasks**, enter a title and expand **Add details**.

| Field | Value |
| --- | --- |
| Title | Return zero minutes for blank articles |
| Description | Update `readingMinutes` to handle empty and whitespace-only input. Add regression tests. Keep the 200-word rounding rule. |
| Run in a separate Git worktree | On |
| Check commands | `node --test` |
| Acceptance checklist | Empty and whitespace-only articles return 0. A 200-word article returns 1. A 201-word article returns 2. Enter one condition per line. |

**Review the result.** Add the card, choose **Send to agent** and select the idle pane. After the run, open **Review changes & checks**. Inspect both files, the new tests and their exit status. Tick each verified condition. Use **Commit & merge** to bring the inspected revision back to the starting branch, then mark the card **Done**.

You can also try the exercise in **Shell** by editing the two files yourself and running `node --test`. Automatic task handoff requires a supported coding CLI.

## Inside the workspace

| View | What you can do |
| --- | --- |
| **Code** | Tile up to 16 panes per project. Drag a header to dock or swap panes, resize splits or use **Tidy**. Save launch presets. Broadcast a prompt to one pane, idle panes or every pane. |
| **Agent** | Create scheduled routines, inspect earlier runs and open the corresponding Review card. |
| **Tasks** | Track work through **To do → In progress → Review → Done**. Set prerequisites, checks and acceptance criteria. |
| **Swarm** | Give a Lead a mission, delegate work to visible teammates and track each recipient’s progress. |
| **Needs you** | Open the bell to jump to a waiting terminal, unresolved delivery, failed check, review, interrupted team, routine or account across projects. |
| **Quota** | Compare account limits, see why an account was excluded and preview the allocation before **Run plan** or **Auto-dispatch**. |
| **Memory** | Read, edit, link and search project notes. Explore connections in the graph. |
| **Browser** | Preview a local development server in tabs, try viewport sizes and open developer tools. |

### Supported tools

| Tool | Executable on `PATH` | Integration |
| --- | --- | --- |
| Claude Code | `claude` | Project tools |
| Codex | `codex` | Project tools |
| Antigravity | `agy` | Project tools |
| Cursor Agent | `cursor-agent`, then `agent` | Code terminal |
| Gemini CLI | `gemini` | Code terminal |
| GitHub Copilot | `copilot` | Code terminal |
| Aider | `aider` | Code terminal |
| Shell | Your system shell | Interactive commands |

**Project tools** include the workspace MCP bridge, Swarm, isolated tasks and scheduled routines. Model, quota and account controls vary by provider. **Code terminal** integrations support interactive sessions, Broadcast and manually assigned tasks in a shared folder. Configure their models and credentials in the CLI itself. Check which executable `agent` resolves to if you have several tools with that name.

### Agent and Tasks

In **Agent → New routine**, choose a CLI and schedule. Start with **Allow file edits** off. For example, ask the agent to list tests affected by the last commit and explain why. **Run now** lets you inspect the result before depending on a schedule. Routines use the project folder and run while the desktop app is open. Several missed slots produce one catch-up run. Paused slots are skipped.

A successful run is linked to a single Review card. If the destination workspace is missing, use **File in Review** to choose a project or **Dismiss** to discard the pending result. If saving fails, the app retries and offers **Retry now**.

- **Delivery.** A submitted prompt can still be waiting for agent activity. For **Delivery unknown**, inspect the original terminal and session history first. You can send completed work to review or confirm that the task never arrived.
- **Isolation.** Worktrees start from committed code. Install dependencies separately and arrange any required local configuration. Worktrees share Git objects and access to the machine.
- **Verification.** Checks run in order with a ten-minute timeout per command. Check failures and edits after verification block integration. Rerun checks after a restart. Tasks without check commands require manual review.
- **Integration.** Keep the starting checkout clean. Review conflicts before merging. A prerequisite must be done and its isolated changes integrated. Deleting a card leaves its branch and worktree in place. Use `git worktree list` to locate them.
- **Handoff.** In Review, inspect the changed files and use **Preview report → Copy Markdown**. Read the result before sharing it. Automatic redaction can miss private details.

### Swarm and recovery

The Lead owns the mission and can work alone. For parallel work, assign a teammate a specific outcome, the files they can change and a way to verify the result. Members work in visible Code panes. A project can require independent review, or the Lead can request it for one task.

Messages track delivery per recipient. The app distinguishes a draft in the input box, a submitted prompt and a response. The Lead must read and resolve relevant questions, blockers and reviews before accepting a task. A summary alone is insufficient. If a prompt or menu is ambiguous, inspect the terminal before resending. The app may wait for your help.

**Stop** saves the stopped state. If the UI reports a save failure, retry it. **Recovery** shows pending work and what **Resume** will do after you reopen the app. Check the recipient status before retrying any message.

### Accounts and quota

- Use **Accounts** to manage sign-ins. In a Claude Code or Codex pane, **Backups** lets you order trusted accounts. **Auto-switch and continue** can copy session history to the next account and send `continue` when ready. Enable it only if all selected accounts may access the same project data.
- **Quota** shows the source and time of a reading. A previous reading can remain visible while a provider is unavailable. Reserve forecasts are estimates. Review the plan before letting **Auto-dispatch** start work.
- If a pane stops at a usage limit, check its account, the current reading and any pending terminal prompts. The app can wait for a fresh reading and a clear input before resuming.

## Shortcuts

Use `Cmd` in place of `Ctrl` on macOS.

| Keys | Action |
| --- | --- |
| `Ctrl+Shift+N` | Launch another pane of the focused kind |
| `Ctrl+Shift+W` | Close the focused pane |
| `Ctrl+Shift+T` | Retile the grid |
| `Ctrl+Shift+1` to `9` | Focus a numbered pane |
| `Ctrl+Shift+M` | Maximize or restore a pane |
| `Ctrl+Shift+K` | Toggle Tasks |

## Data and permissions

Open projects you trust. Terminal commands, task checks and scheduled routines execute on your computer. Review commands before running them. Prompts, files and tool output may be sent to the provider you select.

| Location | What belongs there |
| --- | --- |
| Electron user data directory | App state, workspace references, account profiles, runs and Swarm records. Treat the whole directory as private. |
| `.wsa/memory/` inside a project | Markdown notes shared with project agents. Check the project's ignore rules before committing. |
| Git common directory under `workspace-agent/worktrees/` | Isolated task checkouts, with branches named `wsa/task-<id>`. |
| CLI profile directories | Provider settings, session history and sign-in data. Keep them out of commits and issue attachments. |

Claude Code and Codex receive the `workspace_agent` MCP bridge through launch arguments. Antigravity uses a global MCP entry that the app may register. Inspect it with `agy mcp list`. The bridge routes calls through a local server and identifies the originating pane.

### Account and file safety

- **Codex profiles.** Each profile keeps its own permission settings. Review the full-access warning in Accounts before using an existing profile or switching to a backup. Older versions may have copied full access from the default profile. Check each profile’s `config.toml` and choose the permissions you intend. Upgrading leaves existing settings in place.
- **Agent credentials.** Agent processes filter common credential variables by name. A plain Shell keeps the usual environment. For intentional access, list variable names in `WSA_ENV_ALLOW_CODEX` or `WSA_ENV_ALLOW_CLAUDE`. For a separate pane account, append an underscore and its uppercase account ID to that variable name. Never put the key value in this list. Processes running as the same OS user may still have access to that user's files.
- **Pasted files.** Temporary copies go in the `pastes` folder of the app profile with a default lifetime of 24 hours. Set `WSA_PASTE_RETENTION_HOURS` to a value from 1 to 168 to adjust it. Cleanup runs on startup and hourly. Files made by older versions in the system temporary folder may still need manual review.
- **Local tools.** Each pane receives a separate MCP credential that expires when the process exits. Keep `wsa-connections` private.

## Build and test

Run these commands at the repository root after `npm ci --include=optional`.

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start Electron with hot reload |
| `npm run typecheck` | Check main, preload and renderer types |
| `npm test` | Run main, shared and renderer tests |
| `npm run test:ui` | Build and exercise Electron with temporary profiles and local CLI fixtures |
| `npm run build` | Build into `out/` |
| `npm run preview` | Launch the compiled app after a build |
| `npm run dist` | Build a native installer in `dist/` without publishing |

Build on the target platform. The [native build workflow](../.github/workflows/platform-build.yml) defines these targets and smoke tests.

| Platform | Command | Artifact |
| --- | --- | --- |
| Windows x64 | `npm run dist:win -- --x64` | NSIS `.exe` |
| macOS Apple Silicon or Intel | `npm run dist:mac -- --arm64` or `npm run dist:mac -- --x64` | `.dmg` |
| Linux x64 | `npm run dist:linux -- --x64` | `.AppImage` |

For example, check a Windows build with `node scripts/platform-smoke.mjs dist/win-unpacked/WorkSpaceAgent.exe`. To prepare a signed Windows x64 release, configure a trusted signing certificate in electron-builder and use `npm run release:win`. This command checks the app and installer signatures and creates a SHA-256 file without uploading anything. Use `npm run verify:win` to repeat the check. Live provider sessions can consume quota. The standard test suite uses local fixtures.

### Source map

| Path | Responsibility |
| --- | --- |
| [src/main](../src/main) | Electron lifecycle, terminal processes, CLI discovery, persistence and feature services |
| [src/preload](../src/preload) | Typed `window.api` bridge between Electron and the UI |
| [src/shared](../src/shared) | Shared models and feature contracts |
| [src/renderer/src](../src/renderer/src) | React, Zustand, xterm.js, grid layout, board and feature views |
| [scripts](../scripts) | Electron scenarios, platform smoke tests and Swarm fixtures |
| [build](../build) | App icons and native dependency checks |

## Troubleshooting

| Symptom | First check |
| --- | --- |
| CLI shows as missing | Run the executable in a normal terminal. Verify its path, then refresh or restart the app. |
| Starting the app focuses an existing window | Launch development with a separate `WSA_USER_DATA` directory. |
| Terminal fails to start on another machine | Run `npm ci --include=optional` on that OS and architecture. Avoid copying `node_modules` between machines. |
| Worktree or merge is blocked | Open the repository root, check `git status`, prerequisites and the latest check output. |
| A task appears stuck | Open **Needs you**, inspect its original pane and check for a trust dialog, draft, exhausted quota or unknown delivery. |

## Contributing and license

Read [CONTRIBUTING.md](../CONTRIBUTING.md) for local checks and pull requests. Use [GitHub Issues](https://github.com/Mieruko/WorkSpaceAgent/issues) for bugs and feature requests. For sensitive reports, follow [SECURITY.md](../SECURITY.md).

See the [project license](../LICENSE). Third-party components keep their own licenses. External services are subject to their providers’ terms.
