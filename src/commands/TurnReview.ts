import * as vscode from "vscode";
import { localize } from "../localize";
import type { AgentFileEvent } from "../session/AgentSession";
import type { DiffHunk } from "../model";
import type { ReviewSession } from "../session/ReviewSession";
type Turn = { sessionId: string; externalTurnId?: string; turnNumber: number };
export type TurnAction = "accept" | "reject" | "mark" | "skip" | "stop";
import type { HunkCommands } from "./HunkCommands";

interface Review {
  turn?: { key: string; number: number };
  skipped: DiffHunk[];
  current?: DiffHunk;
  file?: AgentFileEvent;
  skippedFiles: Set<string>;
}

export class TurnReview implements vscode.Disposable {
  private readonly change = new vscode.EventEmitter<void>();
  readonly onDidChange = this.change.event;
  private review?: Review;
  private busy = false;
  private readonly diffSubscription: vscode.Disposable;

  constructor(private readonly session: ReviewSession, private readonly commands: HunkCommands) {
    this.diffSubscription = session.diffs.onDidChange(() => {
      const review = this.review;
      if (!review || review.turn || this.busy) { return; }
      if (review.current) {
        const current = review.current;
        const hunks = session.diffs.get(vscode.Uri.parse(current.uri))?.hunks;
        const latest = hunks?.find((hunk) => hunk.baselineStartOffset === current.baselineStartOffset);
        if (latest) { review.current = latest; }
      } else if (review.file) {
        const latest = session.diffs.getPendingObservation(review.file.payload.uri);
        if (latest) { review.file = latest; }
      }
    });
  }

  async start(item?: Turn): Promise<void> {
    if (this.busy) { return; }
    this.stop();
    const review: Review = {
      turn: item?.externalTurnId ? { key: JSON.stringify([item.sessionId, item.externalTurnId]), number: item.turnNumber } : undefined,
      skipped: [], skippedFiles: new Set(),
    };
    this.review = review;
    this.busy = true;
    try {
      if (item?.externalTurnId) {
        await this.session.flushCodexChanges();
        const events = this.session.agentSessions.getSession(item.sessionId)?.events ?? [];
        const files = new Set(events.flatMap((event) => event.externalTurnId === item.externalTurnId &&
          event.type === "file-modified" ? [event.payload.uri] : []));
        await Promise.all([...files].map((file) => this.session.recompute(vscode.Uri.parse(file))));
      }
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
      const file = review.file;
      if ((current && !this.session.diffs.getHunk(vscode.Uri.parse(current.uri), current.id)) ||
          (file && this.session.diffs.getPendingObservation(file.payload.uri)?.id !== file.id)) {
        await this.next(review);
      }
    } finally { this.busy = false; }
  }

  get current() {
    const review = this.review;
    if (!review || (!review.file && !review.current)) { return undefined; }
    const uri = review.file?.payload.uri ?? review.current!.uri;
    const id = review.file?.id ?? review.current!.id;
    const { pending, files } = this.pendingItems(review);
    const remaining = pending.length + files.length;
    const title = review.turn
      ? localize(`Review turn ${review.turn.number} · ${remaining} remaining`, `审查第 ${review.turn.number} 轮 · 剩余 ${remaining} 处`)
      : localize(`Review pending changes · ${remaining} remaining`, `审查本轮 · 剩余 ${remaining} 处`);
    return { key: JSON.stringify([review.turn?.key, id]), uri, file: !!review.file, title };
  }

  async actions(): Promise<void> {
    const current = this.current;
    if (!current || this.busy) { return; }
    const choices: { label: string; action: TurnAction }[] = current.file
      ? [{ label: localize("Mark reviewed and continue", "标记已审并继续"), action: "mark" }]
      : [{ label: localize("Accept and continue", "接受并继续"), action: "accept" },
        { label: localize("Reject and continue", "拒绝并继续"), action: "reject" }];
    choices.push({ label: localize("Skip", "跳过"), action: "skip" }, { label: localize("Exit", "退出"), action: "stop" });
    const selected = await vscode.window.showQuickPick(choices, {
      title: current.title, placeHolder: vscode.workspace.asRelativePath(vscode.Uri.parse(current.uri)),
    });
    if (selected) { await this.act(selected.action, current.key); }
  }

  async act(action: TurnAction, key: string): Promise<void> {
    const review = this.review;
    if (!review || this.busy || this.current?.key !== key) { return; }
    if (action === "stop") { this.stop(); return; }
    const hunk = review.current;
    if (hunk && action === "accept") { return this.decide((allow) => this.commands.acceptHunk(hunk.uri, hunk.id, allow)); }
    if (hunk && action === "reject") { return this.decide((allow) => this.commands.rejectHunk(hunk.uri, hunk.id, allow)); }
    this.busy = true;
    try {
      if (action === "skip" && hunk) { review.skipped.push(hunk); }
      else if (action === "skip" && review.file) { review.skippedFiles.add(review.file.id); }
      else if (action === "mark" && review.file) { this.session.markFileReviewed(review.file.payload.uri, review.file.id); }
      else { return; }
      await this.next(review);
    } finally { this.busy = false; }
  }

  async markFile(uri: string, id: string): Promise<void> {
    const current = this.current;
    if (current && this.review?.file?.id === id) { await this.act("mark", current.key); }
    else { this.session.markFileReviewed(uri, id); }
  }

  private belongsTo(hunk: DiffHunk, review: Review): boolean {
    if (!review.turn) { return true; }
    const turns = this.session.turnAttribution.get(hunk);
    return turns?.size === 1 && turns.has(review.turn.key);
  }

  private pendingItems(review: Review) {
    const hunks = this.session.diffs.getAll().flatMap((file) => file.hunks);
    const pending = hunks.filter((hunk) => this.belongsTo(hunk, review) && !review.skipped.some((skip) =>
      skip.uri === hunk.uri && skip.currentStartOffset === hunk.currentStartOffset &&
      skip.currentText === hunk.currentText && skip.baselineText === hunk.baselineText));
    const files = this.session.diffs.getObservations().filter((file) => !review.skippedFiles.has(file.id) &&
      (!review.turn || JSON.stringify([file.sessionId, file.externalTurnId]) === review.turn.key))
      .sort((a, b) => a.payload.uri.localeCompare(b.payload.uri));
    return { pending, files };
  }

  private async next(review: Review, starting = false): Promise<void> {
    await this.session.flushCodexChanges();
    if (this.review !== review) { return; }
    const { pending, files } = this.pendingItems(review);
    if (!pending.length && files.length) {
      review.current = undefined;
      review.file = files[0];
      this.refresh();
      await vscode.commands.executeCommand("cursorForgery.openObservedFile", review.file.payload.uri, review.file.id);
      return;
    }
    if (!pending.length) {
      this.stop();
      const skipped = review.skipped.length + review.skippedFiles.size;
      const message = starting ? localize("No pending changes to review.", "没有待审查的变更。")
        : localize(`Review finished. Skipped: ${skipped}.`, `本轮审查结束，已跳过 ${skipped} 处。`);
      void vscode.window.showInformationMessage(message + this.sharedChangesMessage(review));
      return;
    }
    if (starting && review.turn) {
      const message = this.sharedChangesMessage(review);
      if (message) { void vscode.window.showInformationMessage(message.trim()); }
    }
    review.file = undefined;
    review.current = pending[0];
    this.refresh();
    await this.commands.openHunk(review.current.uri, review.current.id);
  }

  private sharedChangesMessage(review: Review): string {
    const turn = review.turn;
    if (!turn) { return ""; }
    const mixed = this.session.diffs.getAll().flatMap((file) => file.hunks).filter((hunk) => {
      const owners = this.session.turnAttribution.get(hunk);
      return owners && owners.size > 1 && owners.has(turn.key);
    }).length;
    return mixed ? localize(` Use Review this turn in Agent Changes for the ${mixed} cross-turn change(s).`,
      ` 有 ${mixed} 处跨轮合并的变更，可在“Agent 变更”中点击“审查本轮”一起处理。`) : "";
  }

  refresh(): void { this.change.fire(); }

  stop(): void {
    this.review = undefined;
    this.change.fire();
  }

  dispose(): void {
    this.diffSubscription.dispose();
    this.change.dispose();
  }
}
