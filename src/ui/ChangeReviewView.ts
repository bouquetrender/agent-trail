import * as vscode from "vscode";
import { randomBytes } from "crypto";
import { localize as t } from "../localize";
import type { TurnAction, TurnReview } from "../commands/TurnReview";
import type { ReviewSession } from "../session/ReviewSession";
import { AllAgentChangesItem, ChangeTreeProvider, CurrentTurnItem, FileChangeItem, HunkChangeItem, ObservedFileItem } from "./ChangeTreeProvider";

const escape = (value: string) => value.replace(/[&<>"']/g, (char) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

export class ChangeReviewView implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private ready = false;
  private timer?: NodeJS.Timeout;
  private readonly expanded = new Set(["pending"]);
  private readonly actions = new Map<string, () => unknown>();
  private readonly subscriptions: vscode.Disposable[];

  constructor(private readonly extension: vscode.Uri, private readonly tree: ChangeTreeProvider,
    private readonly session: ReviewSession, private readonly turns: TurnReview) {
    this.subscriptions = [tree.onDidChangeTreeData(() => this.refresh()), turns.onDidChange(() => this.refresh()),
      session.onDidChangeState((state) => {
        if (state === "capturing") { this.expanded.clear(); this.expanded.add("pending"); this.actions.clear(); }
        this.refresh();
      })];
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.ready = false;
    const media = vscode.Uri.joinPath(this.extension, "media");
    const web = view.webview;
    web.options = { enableScripts: true, localResourceRoots: [media] };
    const nonce = randomBytes(18).toString("hex");
    const asset = (name: string) => web.asWebviewUri(vscode.Uri.joinPath(media, name)).toString();
    const messages = web.onDidReceiveMessage(async (message) => {
      if (message?.ready === true) { this.ready = true; this.refresh(); return; }
      if (typeof message?.action === "string") {
        try { await this.actions.get(message.action)?.(); }
        catch (error) { void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error)); }
      }
    });
    const visibility = view.onDidChangeVisibility(() => this.refresh());
    view.onDidDispose(() => {
      messages.dispose(); visibility.dispose();
      if (this.view === view) { this.view = undefined; this.ready = false; this.actions.clear(); }
    });
    web.html = `<!DOCTYPE html><html><head><meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource}; script-src 'nonce-${nonce}'">
      <link rel="stylesheet" href="${asset("changes.css")}"></head><body><main id="changes"></main>
      <script nonce="${nonce}" src="${asset("changes.js")}"></script></body></html>`;
    this.refresh();
  }

  collapseAll(): void {
    this.expanded.clear();
    this.refresh();
  }

  refresh(): void {
    if (this.view) { this.view.title = t("Agent Changes", "Agent 变更"); }
    if (this.timer || !this.view?.visible || !this.ready) { return; }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.view?.visible && this.ready) { void this.view.webview.postMessage({ html: this.render() }); }
    }, 0);
  }

  private button(key: string, text: string, run: () => unknown, css = "action", title = text, expanded?: boolean): string {
    this.actions.set(key, run);
    return `<button class="${css}" data-action="${escape(key)}" title="${escape(title)}"${expanded === undefined ? "" : ` aria-expanded="${expanded}"`}>${escape(text)}</button>`;
  }

  private toggle(id: string, label: string, css: string, title: string): string {
    const open = this.expanded.has(id);
    return this.button("toggle:" + id, (open ? "▾ " : "▸ ") + label, () => {
      if (open) { this.expanded.delete(id); } else { this.expanded.add(id); }
      this.refresh();
    }, css, title, open);
  }

  private command(key: string, label: string, command: string, args: unknown[], css = "action", title = label): string {
    return this.button(key, label, () => vscode.commands.executeCommand(command, ...args), css, title);
  }

  private render(): string {
    this.actions.clear();
    const roots = this.tree.getChildren();
    if (!roots.length) {
      const state = this.session.getState();
      if (!vscode.workspace.workspaceFolders?.length) {
        return this.command("folder", t("Open Folder", "打开文件夹"), "vscode.openFolder", []);
      }
      if (state === "capturing") { return escape(t("Capturing review baseline…", "正在捕获审查基线…")); }
      if (state === "inactive") {
        return this.command("start", t("Start Session", "开始会话"), "cursorForgery.startSession", []);
      }
      return `<div class="empty">${t("No pending changes.", "暂无待审查变更。")}</div>` +
        this.command("timeline", t("Session Timeline", "会话时间线"), "cursorForgery.timeline.focus", []) + " " +
        this.command("connect", t("Connect Codex", "接入 Codex"), "cursorForgery.connectCodex", []);
    }
    let html = "";
    const current = this.turns.current;
    for (const root of roots) {
      if (!(root instanceof CurrentTurnItem || root instanceof AllAgentChangesItem)) { continue; }
      const pending = root instanceof CurrentTurnItem;
      const count = this.session.diffs.getListedFileCount();
      const label = String(root.label);
      const title = this.toggle(root.id!, label, "name", label);
      let action = "";
      if (pending && count && !current) {
        action = this.button("start-turn", t("Review this turn", "审查本轮"), () => this.turns.start(), "action primary");
      }
      if (pending && count) {
        action += this.command("pass-all", t("Pass all", "全部通过"), "cursorForgery.acceptAll", [], "action",
          t("Keep all currently pending changes", "保留当前列表中的全部修改并完成审查"));
      }
      html += `<section><div class="heading"><div class="row section">${title}${pending ? `<span class="meta">${t(`${count} files`, `${count} 个文件`)}</span>` : ""}${action}</div>`;
      if (pending) {
        html += this.reviewBar(current);
        if (!count) { html += `<div class="empty muted">${t("No pending changes.", "暂无待审查变更。")}</div>`; }
      }
      html += "</div>";
      if (this.expanded.has(root.id!)) {
        for (const item of this.tree.getChildren(root)) {
          if (item instanceof FileChangeItem || item instanceof ObservedFileItem) { html += this.fileRow(item, pending, current?.uri); }
        }
      }
      html += "</section>";
    }
    return html;
  }

  private reviewBar(current: TurnReview["current"]): string {
    if (!current) { return ""; }
    const action = (kind: TurnAction, label: string, primary = false) => this.button(kind + ":" + current.key, label,
      () => this.turns.act(kind, current.key), primary ? "action primary" : "action");
    const decision = current.file ? action("mark", t("✓ Mark reviewed and continue", "✓ 标记已审并继续"), true) :
      action("accept", t("✓ Accept and continue", "✓ 接受并继续"), true) + action("reject", t("Reject and continue", "拒绝并继续"));
    return `<div class="review"><strong>${escape(current.title)}</strong>
      <span class="filename">${escape(vscode.workspace.asRelativePath(vscode.Uri.parse(current.uri)))}</span>
      <div class="actions">${decision}${action("skip", t("Skip", "跳过"))}${action("stop", t("Exit", "退出"))}</div></div>`;
  }

  private fileRow(item: FileChangeItem | ObservedFileItem, pending: boolean, currentUri?: string): string {
    const observed = item instanceof ObservedFileItem;
    const key = observed ? item.id + ":" + item.event.id : item.id!;
    const label = String(item.label);
    const hasChildren = !observed && item.fileDiff.hunks.length > 0;
    const toggle = hasChildren ? this.toggle(key, "", "disclose", t("Show or hide change hunks", "展开或收起变更块")) : "";
    const name = item.command ? this.command("open:" + key, label, item.command.command, item.command.arguments ?? [], "name", String(item.tooltip)) : escape(label);
    const meta = item.description ? `<span class="meta" title="${escape(String(item.description))}">${escape(String(item.description))}</span>` : "";
    let actions = "";
    if (observed) {
      actions += this.command("compare:" + key, t("Compare", "对比"), "cursorForgery.inspectObservedFile", [item.uri.toString(), item.event.id]);
      if (pending) {
        actions += this.command("pass:" + key, t("Pass", "通过"), "cursorForgery.acceptFile", [item.uri, item.event.id], "action",
          t("Keep file changes and mark reviewed", "保留该文件的修改并标记为已审查"));
      }
    } else if (pending && hasChildren) {
      const hunk = item.fileDiff.hunks[0];
      actions += this.command("compare:" + key, t("Compare", "对比"), "cursorForgery.openHunkDiff", [hunk.uri, hunk.id]);
      actions += this.command("pass:" + key, t("Pass", "通过"), "cursorForgery.acceptFile", [item.uri]);
      actions += this.command("reject:" + key, t("Reject", "拒绝"), "cursorForgery.rejectFile", [item.uri]);
    }
    const active = pending && currentUri === item.uri.toString();
    let html = `<div class="row file${active ? " current" : ""}"><div class="identity">${toggle}${name}${meta}</div><div class="actions">${actions}</div></div>`;
    if (hasChildren && this.expanded.has(key)) {
      for (const child of this.tree.getChildren(item)) {
        if (!(child instanceof HunkChangeItem) || !child.command) { continue; }
        const args = [child.uri.toString(), child.hunkId];
        const open = this.command("open:" + child.id, String(child.label), child.command.command, child.command.arguments ?? [], "name", String(child.tooltip));
        const controls = pending ? this.command("accept:" + child.id, t("✓ Accept", "✓ 接受"), "cursorForgery.acceptHunk", args) +
          this.command("reject:" + child.id, t("Reject", "拒绝"), "cursorForgery.rejectHunk", args) +
          this.command("request:" + child.id, t("Request change", "请求修改"), "cursorForgery.requestHunkChange", args) : "";
        html += `<div class="row hunk">${open}<span class="meta">${escape(String(child.description ?? ""))}</span><div class="actions">${controls}</div></div>`;
      }
    }
    return html;
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.actions.clear();
    this.subscriptions.forEach((entry) => entry.dispose());
  }
}
