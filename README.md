# WorkSpaceAgent

[![Source version](https://img.shields.io/github/package-json/v/Mieruko/WorkSpaceAgent?style=flat-square&label=source&color=087fba)](package.json)
[![Node.js 22](https://img.shields.io/badge/Node.js-22-398744?style=flat-square)](https://nodejs.org/en/download)
[![Native builds](https://img.shields.io/github/actions/workflow/status/Mieruko/WorkSpaceAgent/platform-build.yml?branch=main&style=flat-square&label=build)](https://github.com/Mieruko/WorkSpaceAgent/actions/workflows/platform-build.yml)
[![Noncommercial license](https://img.shields.io/badge/license-noncommercial-7655C6?style=flat-square)](LICENSE)

WorkSpaceAgent brings Claude Code, Codex and other coding tools into one desktop app. Run agents side by side, give each task its own Git worktree, and review the changes and test results before you merge.

**[Read the guide](docs/guide.md)** · [Tiếng Việt](README.vi.md)

<a href="https://github.com/Mieruko/WorkSpaceAgent-Releases/releases/download/v0.1.0/workspaceagent_3d_46s.mp4">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="./docs/images/code-grid.png">
    <img src="./docs/images/intro.webp" alt="WorkSpaceAgent demo showing the terminal grid, Swarm, code review, Memory and Quota. Click to download the video with audio." width="960">
  </picture>
</a>

[Download the introduction with sound](https://github.com/Mieruko/WorkSpaceAgent-Releases/releases/download/v0.1.0/workspaceagent_3d_46s.mp4) · 46 seconds · 1080p MP4

## Get started

**[Download WorkSpaceAgent 0.1.5 for Windows x64](https://github.com/Mieruko/WorkSpaceAgent-Releases/releases/download/v0.1.5/WorkSpaceAgent-0.1.5-win-x64.exe)** · [Release notes](https://github.com/Mieruko/WorkSpaceAgent-Releases/releases/tag/v0.1.5) · [SHA-256](https://github.com/Mieruko/WorkSpaceAgent-Releases/releases/download/v0.1.5/SHA256SUMS.txt)

The installer and app are **unsigned**. Compare the SHA-256 with the release notes, save your work and close WorkSpaceAgent before updating.

**From source on Windows, macOS or Linux** — Install Git and Node.js 22.12 or newer with npm, then run the following commands in a terminal.

```sh
git clone https://github.com/Mieruko/WorkSpaceAgent.git
cd WorkSpaceAgent
npm ci --include=optional
npm run dev
```

1. Click **+** next to **Workspaces** and open a project folder.
2. In **Code**, pick a tool and click **Launch**. Choose **Shell** to try the terminal without an AI account.
3. Open **Tasks** to send work to an idle agent. The **Needs you** bell takes you to prompts and results waiting for your review.

For CLI setup, a separate development profile and help with installation, see the [quick start](docs/guide.md#quick-start).

## First project

Fix a small bug in the [reading-time example](examples/reading-time). An empty article currently takes one minute to read. The [step-by-step walkthrough](docs/guide.md#first-project) shows how to give that bug to an agent, run `node --test`, inspect the diff and merge the fix.

## Working with agents

- **Code** runs up to 16 terminals per workspace. Save a set of tools as a preset or send one prompt to several panes.
- **Agent** runs tasks on a schedule and links each successful run to a card in **Review**.
- **Swarm** lets a Lead delegate work to teammates, track replies and check results before accepting a task.

Claude Code, Codex and Antigravity support project tools. Cursor Agent, Gemini CLI, GitHub Copilot and Aider run in the terminal grid. See [supported tools](docs/guide.md#supported-tools) for the commands and capabilities of each integration.

## Feedback and contributions

[Report a bug](https://github.com/Mieruko/WorkSpaceAgent/issues/new) with the steps to reproduce it, your OS and the CLI version. For sensitive issues, [report a vulnerability privately](https://github.com/Mieruko/WorkSpaceAgent/security/advisories/new).

To contribute, start with the [project structure](docs/guide.md#source-map) and [testing instructions](CONTRIBUTING.md).

## Data and privacy

WorkSpaceAgent stores its workspace state on your computer. Project notes live in `.wsa/memory/`. Commands and scheduled routines run with local permissions. The CLI you choose may send prompts, code and tool output to its provider. Check the [data and permissions guide](docs/guide.md#data-and-permissions) before sharing a workspace or switching accounts.

## License

This revision of WorkSpaceAgent is available under the [PolyForm Noncommercial License 1.0.0](LICENSE). You can study, modify and share the code for noncommercial projects under its terms. Commercial use outside the permitted purposes requires separate permission from the copyright holder.

Earlier copies remain subject to the terms under which they were released. Third-party components retain their own licenses.
