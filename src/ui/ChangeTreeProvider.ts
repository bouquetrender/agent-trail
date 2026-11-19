import * as vscode from "vscode";
import * as path from "path";
import { localize } from "../localize";
import type { AgentFileEvent } from "../session/AgentSession";
import type { DiffService } from "../diff/DiffService";
import type { AgentFileChangeKind, DiffHunk, FileDiff } from "../model";

export class CurrentTurnItem extends vscode.TreeItem {
  constructor(fileCount = 0, hunkCount = 0, observed = 0) {
    super(localize("Pending Review", "待审查"), vscode.TreeItemCollapsibleState.Expanded);
    this.id = "pending";
    this.description = localize(
      `${fileCount} file${fileCount === 1 ? "" : "s"} · ${hunkCount} change${hunkCount === 1 ? "" : "s"}`,
      `${fileCount} 个文件 · ${hunkCount} 处变更`,
    );
    if (observed) {
      this.description = localize(`${fileCount} files · ${hunkCount} hunks · ${observed} file-level`,
        `${fileCount} 个文件 · ${hunkCount} 个变更块 · ${observed} 项文件级审查`);
    }
  }
}

export class AllAgentChangesItem extends vscode.TreeItem {
  constructor() {
    super(localize("History", "历史记录"), vscode.TreeItemCollapsibleState.Collapsed);
    this.id = "history";
    this.description = localize("Reference only", "仅供参考");
    this.tooltip = localize("Recorded changes from this session, including reviewed changes. Opens the current file; historical line positions may have shifted.", "本次会话的变更记录，包含已审查的变更。点击打开当前文件，历史行号可能已经变化。");
  }
}

export class FileChangeItem extends vscode.TreeItem {
  readonly contextValue: string;

  constructor(
    readonly uri: vscode.Uri,
    readonly fileDiff: FileDiff,
    readonly reviewable = true,
    readonly kind: AgentFileChangeKind = "modified",
    directory = "",
  ) {
    super(
      path.basename(uri.fsPath),
      kind === "modified"
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None,
    );
    this.contextValue = reviewable
      ? "cursorForgery.file"
      : "cursorForgery.historyFile";
    this.id = `${reviewable ? "pending" : "history"}:${kind}:${uri.toString()}`;
    this.resourceUri = uri;
    this.iconPath = vscode.ThemeIcon.File;
    if (kind === "modified") {
      const added = fileDiff.hunks.reduce((sum, hunk) => sum + hunk.newLineCount, 0);
      const removed = fileDiff.hunks.reduce((sum, hunk) => sum + hunk.oldLineCount, 0);
      this.description = `+${added} −${removed} · ` + localize(`${fileDiff.hunks.length} hunk${
        fileDiff.hunks.length === 1 ? "" : "s"
      }`, `${fileDiff.hunks.length} 处变更`);
      this.tooltip = uri.fsPath;
    } else {
      this.description = kind === "added" ? localize("Added", "新增") : localize("Deleted", "删除");
      this.tooltip = `${uri.fsPath} (${this.description})`;
    }
    if (directory) { this.description += ` · ${directory}`; }
    if (!reviewable) {
      this.tooltip = `${this.tooltip}\n${localize("Reference only. Opens the current file; historical line positions may have shifted.", "仅供参考。点击打开当前文件，历史行号可能已经变化。")}`;
    } else {
      this.tooltip = `${this.tooltip}\n${localize("Accept advances the review baseline; editor Undo cannot undo acceptance.", "接受变更会更新审查基线，编辑器的撤销操作无法撤销接受。")}`;
    }
    const firstHunk = fileDiff.hunks[0];
    if (firstHunk) {
      this.command = {
        command: "cursorForgery.openHunk",
        title: localize("Open First Change", "打开首处变更"),
        arguments: [uri.toString(), firstHunk.id, !reviewable],
      };
    }
  }
}

export class ObservedFileItem extends vscode.TreeItem {
  readonly contextValue: string;

  constructor(readonly uri: vscode.Uri, readonly event: AgentFileEvent, directory: string, reviewed = false) {
    super(path.basename(uri.fsPath), vscode.TreeItemCollapsibleState.None);
    this.id = (reviewed ? "reviewed:" : "observed:") + uri.toString();
    this.contextValue = reviewed ? "cursorForgery.historyFile" : "cursorForgery.observedFile";
    this.resourceUri = uri;
    this.iconPath = vscode.ThemeIcon.File;
    const kind = event.type === "file-created" ? localize("Added", "新增") :
      event.type === "file-deleted" ? localize("Deleted", "删除") : localize("Modified", "修改");
    const source = event.confidence === "reported" ? localize("Reported by Codex", "Codex 已上报") :
      localize("Observed during Codex activity", "Codex 执行期间观察到");
    this.description = [kind, reviewed ? localize("Reviewed", "已审查") : "", directory].filter(Boolean).join(" · ");
    this.tooltip = [uri.fsPath, source, reviewed ? localize("Reviewed", "已审查") : localize(
      "Open the current file. Compare shows the review baseline and can include concurrent writes.",
      "点击文件名打开源码。「对比」展示与审查基线的差异，可能包含同期其他写入。",
    )].join("\n");
    this.command = { command: "cursorForgery.openObservedFile", title: localize("Open file", "打开文件"), arguments: [uri.toString(), event.id] };
  }
}

export class HunkChangeItem extends vscode.TreeItem {
  readonly contextValue: string;

  constructor(
    readonly uri: vscode.Uri,
    readonly hunk: DiffHunk,
    readonly reviewable = true,
  ) {
    super(formatHunkLabel(hunk), vscode.TreeItemCollapsibleState.None);
    this.contextValue = reviewable
      ? "cursorForgery.hunk"
      : "cursorForgery.historyHunk";
    this.id = `${reviewable ? "pending" : "history"}:${uri.toString()}:${hunk.id}`;
    this.description = summarizeHunk(hunk);
    this.tooltip = `@@ -${hunk.oldStartLine + 1},${hunk.oldLineCount} +${hunk.newStartLine + 1},${hunk.newLineCount} @@\n${summarizeHunk(hunk)}`;
    this.command = {
      command: "cursorForgery.openHunk",
      title: localize("Open Change", "打开变更"),
      arguments: [uri.toString(), hunk.id, !reviewable],
    };
    if (!reviewable) {
      this.iconPath = new vscode.ThemeIcon("diff");
      this.tooltip += `\n${localize("Reference only. Opens the current file; historical line positions may have shifted.", "仅供参考。点击打开当前文件，历史行号可能已经变化。")}`;
    }
  }

  get hunkId(): string {
    return this.hunk.id;
  }
}

type ChangeTreeItem =
  | ObservedFileItem
  | CurrentTurnItem
  | AllAgentChangesItem
  | FileChangeItem
  | HunkChangeItem;

export class ChangeTreeProvider
  implements vscode.TreeDataProvider<ChangeTreeItem>, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<
    ChangeTreeItem | undefined | void
  >();
  private readonly diffSubscription: vscode.Disposable;

  readonly onDidChangeTreeData = this.changeEmitter.event;

  constructor(private readonly diffs: DiffService) {
    this.diffSubscription = diffs.onDidChange(() => this.changeEmitter.fire());
  }

  getTreeItem(element: ChangeTreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: ChangeTreeItem): ChangeTreeItem[] {
    if (!element) {
      return this.diffs.hasAgentChanges()
        ? [new CurrentTurnItem(this.diffs.getListedFileCount(), this.diffs.getHunkCount(), this.diffs.getObservationCount()), new AllAgentChangesItem()]
        : [];
    }

    if (element instanceof CurrentTurnItem) {
      const files = this.diffs.getAll();
      const observed = this.diffs.getObservations().map((event) => ({ uri: event.payload.uri, event }));
      const siblings = new Map<string, { uri: string }[]>();
      for (const file of [...files, ...observed]) {
        const name = path.basename(vscode.Uri.parse(file.uri).fsPath);
        const group = siblings.get(name);
        if (group) { group.push(file); } else { siblings.set(name, [file]); }
      }
      const directory = (uri: vscode.Uri) => distinguishingDirectory(uri, siblings.get(path.basename(uri.fsPath)) ?? []);
      const pending = files.map((fileDiff) => {
        const uri = vscode.Uri.parse(fileDiff.uri);
        return new FileChangeItem(uri, fileDiff, true, "modified", directory(uri));
      });
      return [...pending, ...observed.map((file) => {
        const uri = vscode.Uri.parse(file.uri);
        return new ObservedFileItem(uri, file.event, directory(uri));
      })].sort((a, b) => a.uri.fsPath.localeCompare(b.uri.fsPath));
    }

    if (element instanceof AllAgentChangesItem) {
      const files = this.diffs.getAllAgentChanges();
      const history = files.map((fileChange) => {
        const uri = vscode.Uri.parse(fileChange.uri);
        return new FileChangeItem(uri, fileChange, false, fileChange.kind, distinguishingDirectory(uri, files));
      });
      return [...history, ...this.diffs.getReviewedFiles().map((event) => {
        const uri = vscode.Uri.parse(event.payload.uri);
        return new ObservedFileItem(uri, event, vscode.workspace.asRelativePath(uri), true);
      })];
    }

    if (element instanceof FileChangeItem) {
      return element.fileDiff.hunks.map(
        (hunk) => new HunkChangeItem(element.uri, hunk, element.reviewable),
      );
    }

    return [];
  }

  refresh(): void { this.changeEmitter.fire(); }

  dispose(): void {
    this.diffSubscription.dispose();
    this.changeEmitter.dispose();
  }
}

function formatHunkLabel(hunk: DiffHunk): string {
  const deleted = hunk.newLineCount === 0;
  const start = (deleted ? hunk.oldStartLine : hunk.newStartLine) + 1;
  const count = deleted ? hunk.oldLineCount : hunk.newLineCount;
  const range = count > 1 ? `L${start}–${start + count - 1}` : `L${start}`;
  return `${range}${deleted ? localize(" (deleted)", "（原行，已删除）") : ""} · +${hunk.newLineCount} −${hunk.oldLineCount}`;
}

function distinguishingDirectory(uri: vscode.Uri, files: readonly { uri: string }[]): string {
  const name = path.basename(uri.fsPath);
  const others = files.filter((file) => file.uri !== uri.toString())
    .map((file) => vscode.Uri.parse(file.uri))
    .filter((other) => path.basename(other.fsPath) === name);
  if (others.length === 0) { return ""; }
  const directory = path.dirname(vscode.workspace.asRelativePath(uri, true));
  const parts = directory.split(path.sep);
  const otherDirectories = others.map((other) => path.dirname(vscode.workspace.asRelativePath(other, true)).split(path.sep));
  for (let length = 1; length <= parts.length; length++) {
    const suffix = parts.slice(-length).join(path.sep);
    if (otherDirectories.every((other) => other.slice(-length).join(path.sep) !== suffix)) { return suffix; }
  }
  return directory;
}

function summarizeHunk(hunk: DiffHunk): string {
  const candidate = hunk.currentText || hunk.baselineText;
  const firstLine = candidate.split(/\r?\n/, 1)[0].trim();
  return firstLine.length > 60 ? `${firstLine.slice(0, 57)}…` : firstLine;
}
