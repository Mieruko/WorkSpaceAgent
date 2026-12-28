# Contributing to WorkSpaceAgent

[English guide](README.md) · [Hướng dẫn tiếng Việt](README.vi.md) · [Private reports](SECURITY.md)

A good first contribution is a small bug report with a repeatable sequence, a test that reproduces a failure, a correction to either guide or a focused fix.

## Start a change

1. Check [existing issues](https://github.com/Mieruko/WorkSpaceAgent/issues) for related work. Describe the user-visible outcome first.
2. Fork the repository, clone your fork and create a short-lived branch from `main`.
3. Install Node.js 22.12 or newer, npm and Git. Run `npm ci --include=optional` on the machine that will run Electron.
4. Use `npm run dev` to check the affected flow. See the [separate profile instructions](docs/guide.md#quick-start) if you use WorkSpaceAgent for daily work.

## What to test

| Change | Useful evidence |
| --- | --- |
| Task delivery or terminal input | A test with a local CLI fixture, including cancellation, a delayed receipt or a partially drawn prompt |
| Git or storage | A disposable repository, a restart case and a check that unrelated files stayed untouched |
| Renderer | A keyboard path and a pointer test that activates the visible control. Check a 900 × 600 window as well as your usual size. |
| CLI detection or accounts | A temporary home and synthetic account data. Verify missing or stale readings. |
| Documentation | Run the commands from a clean folder, check relative links and update both README files where applicable. |

For application changes, run the relevant checks from the root.

```sh
npm run typecheck
npm test
npm run test:ui
git diff --check
```

The UI suite starts Electron and uses throwaway profiles. A graphical session is required. The [build workflow](.github/workflows/platform-build.yml) also checks the packaged application. If your change touches packaging, record the OS, architecture and result of `node scripts/platform-smoke.mjs <executable>`.

Use local fixtures by default. Some optional scripts can invoke a live provider, access real account profiles and consume quota. Run them only with explicit authorization from the account owner.

## Open a pull request

- Explain the problem, what changed and how a reviewer can reproduce the outcome.
- List commands you ran and any limitations. Include synthetic screenshots for visible changes.
- Review `git diff --cached` and the author email in your commits. Exclude profiles, credentials, runtime logs, project Memory, personal paths, generated builds and dependency folders.
- Keep renderer access to local resources behind the typed preload API. Add a regression test when fixing behavior.
- For issues involving private data or a possible vulnerability, use the [security reporting guide](SECURITY.md).

Contributions are made under the [project license](LICENSE).
