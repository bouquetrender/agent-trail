# AgentTrail

[简体中文](README.md) · English

AgentTrail shows which tools Codex ran and which files changed in your local project. You can review those changes directly in VS Code.

## Features

- **Review code changes.** Open **Agent Changes** in Explorer and click a filename to jump to its source. Click **Compare** next to the file to open its baseline diff. For verified `apply_patch` edits to existing text files, accept or reject one hunk, a file, or all pending hunks. Accept keeps the edit. Reject restores the affected content.
- **Inspect other file changes.** Files created, modified, or deleted while a script or formatter runs are also listed. Click **Compare** next to a file to inspect its diff. Use **Review this turn** to mark it as reviewed, or **Pass all** on the Pending Review row to keep all pending changes. Concurrent writes from other programs can appear here too.
- **Filter build output.** Review skips `.next`, `node_modules`, and `.git`. In Git projects, other untracked files follow Git's ignore rules. New source files are available for review before you stage them.
- **Review a Codex turn.** **Session Timeline** groups tool calls, outcomes, and file changes by turn. Click **Review this turn** in **Agent Changes → Pending Review** to review outstanding changes from all turns together. Edits to the same hunk are reviewed once as a combined diff. Changes arriving during review join the queue, and skipped items stay pending for the next review.
- **Code bookmarks.** Click **Add File Bookmark…** below **Session Timeline** to name and bookmark the active file. A file picker opens if the active tab has no workspace file. You can also right-click a specific file to bookmark it. Bookmarks show their name and project-relative path, can be grouped by task, and reopen with a click. Each workspace keeps its own bookmarks across branch switches.

Search for `@ext:local.agent-trail` in VS Code Settings to show or hide **Agent Changes**, **Session Timeline**, and **Code Bookmarks** individually. Use the **Workspace** tab to apply your choices to the current project.

### Import and export bookmarks

Choose **Export Code Bookmarks…** or **Import Code Bookmarks…** from the **Code Bookmarks → …** menu. The default file, `agenttrail-bookmarks.json`, is UTF-8 JSON with a format version, group names, and bookmarks. Each bookmark has a project-relative `path`, an optional display `name` and `group`, and a `root` hint for multi-root workspaces. Import merges groups by name, preserves empty groups, and keeps the local entry for duplicate paths in the same group and root. Files can be imported even when they are absent from the current branch.

## Installation and setup

Use desktop VS Code **1.138 or later** and a local Codex installation with hooks support.

1. Install AgentTrail. If you have a `.vsix` package, open the **…** menu in the VS Code Extensions view, choose **Install from VSIX…**, and select the file. To build from source, use the commands below.
2. Open and trust the project folder in VS Code. Run **AgentTrail：接入 Codex** from the Command Palette (**AgentTrail: Connect Codex** in English). The extension opens the user-level `~/.codex/hooks.json`. If you set `CODEX_HOME`, use the same directory for VS Code and Codex.
3. Review and trust the AgentTrail hooks in Codex (use `/hooks` in the CLI). Keep the VS Code window open and start a new Codex turn. Tool calls will appear in **Session Timeline** in Explorer.

Connect once per machine. Other trusted local projects use the same hooks. To switch the default interface from Simplified Chinese to English, run **AgentTrail：切换语言 / Change Language**.

### Build and install from source

Run these commands from the repository root with Node.js 22 or later. The last step requires the `code` command on your PATH. You can also select the generated `agent-trail.vsix` in the Extensions view.

```sh
npm ci
npx @vscode/vsce package --out agent-trail.vsix
code --install-extension ./agent-trail.vsix
```
