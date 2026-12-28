# Reporting security concerns

If a report involves account access, private project content or unintended command execution, keep the details out of public issues, pull requests and screenshots.

Use [GitHub private vulnerability reporting](https://github.com/Mieruko/WorkSpaceAgent/security/advisories/new) when available. If GitHub does not offer a private form, ask [the maintainer](https://github.com/Mieruko) for a private reporting channel without posting details of the incident.

Include the affected version or commit, operating system, CPU architecture, CLI version, expected behavior and a minimal reproduction using disposable data. Describe what was exposed or changed. Replace names, local paths, prompts, identifiers and tokens with examples.

## Keep these files private

- CLI home directories, login files, cookies, local MCP bridge credentials in `wsa-connections/`, files in `pastes/` and session histories
- The Electron user data directory, account profiles, task content, Swarm records and application logs
- Project notes in `.wsa/memory/`, terminal captures, private repository URLs and unredacted handoff reports
- Signing keys, provider secrets and environment files

If credentials were shared accidentally, revoke or rotate them with the provider and notify the maintainer privately. Deleting a visible message or file can leave copies in history.

## Local execution

Commands from a project, verification steps and agent routines run on the local computer. A Git worktree separates changes while retaining the access of its process. Inspect the selected project, account and permissions before starting work. Review the destination account before copying a conversation or enabling automatic continuation.
