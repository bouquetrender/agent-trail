import * as vscode from "vscode";
import { localize } from "../localize";
import type { DiffHunk } from "../model";
import type { ReviewSession } from "../session/ReviewSession";
import type { AgentTurnItem } from "../ui/SessionTimelineProvider";
import type { HunkCommands } from "./HunkCommands";

interface Review {
  key: string;
  number: number;
  skipped: DiffHunk[];
  current?: DiffHunk;
  remaining: number;
}

export class TurnReview implements vscode.Disposable {
  private readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 51);
  private review?: Review;
  private busy = false;

  constructor(private readonly session: ReviewSession, private readonly commands: HunkCommands) {
    this.status.command = "cursorForgery.turnReviewActions";
  }

  async start(item?: AgentTurnItem): Promise<void> {
    if (!item?.externalTurnId || this.busy) { return; }
    this.stop();
    const review: Review = {
      key: JSON.stringify([item.sessionId, item.externalTurnId]), number: item.turnNumber, skipped: [], remaining: 0,
    };
    this.review = review;
    this.busy = true;
    try {
      await this.session.flushCodexChanges();
      const events = this.session.agentSessions.getSession(item.sessionId)?.events ?? [];
      const files = new Set(events.flatMap((event) => event.externalTurnId === item.externalTurnId &&
        event.type === "file-modified" ? [event.payload.uri] : []));
      await Promise.all([...files].map((file) => this.session.recompute(vscode.Uri.parse(file))));
      await this.next(review, true);
    } finally {
      this.busy = false;
    }
  }

  async decide(apply: (allowed: (hunk: DiffHunk) => boolean) => Promise<DiffHunk | undefined>): Promise<void> {
    const review = this.review;
    if (!review) { await apply(() => true); return; }
    if (this.busy) { return; }
    this.busy = true;
    try {
      await this.session.flushCodexChanges();
      const current = review.current;
      const applied = await apply((hunk) => {
        if (this.review !== review || !this.belongsTo(hunk, review)) {
          void vscode.window.showInformationMessage(localize("This change is outside the current turn review.", "此处变更不属于当前轮次的独立审查范围。"));
          return false;
        }
        return true;
      });
      if (current && (applied?.id === current.id || !this.session.diffs.getHunk(vscode.Uri.parse(current.uri), current.id) ||
        !this.belongsTo(current, review))) {
        await this.next(review);
      }
    } finally {
      this.busy = false;
    }
  }

  async fileDecision(apply: () => Promise<void>): Promise<void> {
    const review = this.review;
    if (!review) { await apply(); return; }
    if (this.busy) { return; }
    this.busy = true;
    try {
      await apply();
      const current = review.current;
      if (current && !this.session.diffs.getHunk(vscode.Uri.parse(current.uri), current.id)) {
        await this.next(review);
      }
    } finally { this.busy = false; }
  }

  async actions(): Promise<void> {
    const review = this.review;
    const hunk = review?.current;
    if (!review || !hunk || this.busy) { return; }
    const choice = await vscode.window.showQuickPick([
      { label: localize("$(check) Accept and continue", "$(check) 接受并继续"), action: "accept" },
      { label: localize("$(discard) Reject and continue", "$(discard) 拒绝并继续"), action: "reject" },
      { label: localize("$(arrow-right) Skip this change", "$(arrow-right) 跳过此处"), action: "skip" },
      { label: localize("$(close) Exit turn review", "$(close) 退出本轮审查"), action: "stop" },
    ], { title: this.title(review), placeHolder: vscode.workspace.asRelativePath(vscode.Uri.parse(hunk.uri)) + " · L" + (hunk.newStartLine + 1) });
    if (!choice || this.review !== review || review.current !== hunk || this.busy) { return; }
    switch (choice.action) {
      case "stop": this.stop(); break;
      case "skip":
        this.busy = true;
        try {
          review.skipped.push(hunk);
          await this.next(review);
        } finally { this.busy = false; }
        break;
      case "accept": await this.decide((allowed) => this.commands.acceptHunk(hunk.uri, hunk.id, allowed)); break;
      case "reject": await this.decide((allowed) => this.commands.rejectHunk(hunk.uri, hunk.id, allowed)); break;
    }
  }

  private belongsTo(hunk: DiffHunk, review: Review): boolean {
    const turns = this.session.turnAttribution.get(hunk);
    return turns?.size === 1 && turns.has(review.key);
  }

  private async next(review: Review, starting = false): Promise<void> {
    if (this.review !== review) { return; }
    const hunks = this.session.diffs.getAll().flatMap((file) => file.hunks);
    const pending = hunks.filter((hunk) => this.belongsTo(hunk, review) && !review.skipped.some((skip) =>
      skip.uri === hunk.uri && skip.currentStartOffset === hunk.currentStartOffset &&
      skip.currentText === hunk.currentText && skip.baselineText === hunk.baselineText));
    const mixed = hunks.filter((hunk) => {
      const turns = this.session.turnAttribution.get(hunk);
      return turns && turns.size > 1 && turns.has(review.key);
    }).length;
    const shared = mixed ? localize(` ${mixed} cross-turn change(s) remain in Agent Changes.`, ` 有 ${mixed} 处跨轮合并的变更，请在“智能体变更”中审查。`) : "";
    if (!pending.length) {
      this.stop();
      const message = starting ? localize("No pending changes to review for this turn.", "本轮没有可单独审查的待处理变更。")
        : localize(`Turn review finished. Skipped: ${review.skipped.length}.`, `本轮导航结束，已跳过 ${review.skipped.length} 处。`);
      void vscode.window.showInformationMessage(message + shared);
      return;
    }
    if (starting && mixed) { void vscode.window.showInformationMessage(shared.trim()); }
    review.current = pending[0];
    review.remaining = pending.length;
    this.refresh();
    await this.commands.openHunkDiff(review.current.uri, review.current.id);
  }

  private title(review: Review): string {
    return localize(`Review turn ${review.number} · ${review.remaining} remaining`, `审查第 ${review.number} 轮 · 剩余 ${review.remaining} 处`);
  }

  refresh(): void {
    if (!this.review?.current) { return; }
    this.status.text = "$(list-selection) " + this.title(this.review);
    this.status.tooltip = localize("Choose an action for the current change", "选择接受、拒绝、跳过或退出审查");
    this.status.show();
  }

  stop(): void {
    this.review = undefined;
    this.status.hide();
  }

  dispose(): void { this.stop(); this.status.dispose(); }
}
