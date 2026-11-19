import * as vscode from "vscode";
import { localize } from "../localize";
import type { AgentFileEvent } from "../session/AgentSession";
import type { DiffHunk } from "../model";
import type { ReviewSession } from "../session/ReviewSession";
type Turn = { sessionId: string; externalTurnId?: string; turnNumber: number };
export type TurnAction = "accept" | "reject" | "mark" | "skip" | "stop";
import type { HunkCommands } from "./HunkCommands";

interface Review {
  key: string;
  number: number;
  skipped: DiffHunk[];
  current?: DiffHunk;
  file?: AgentFileEvent;
  skippedFiles: Set<string>;
  remaining: number;
}

export class TurnReview implements vscode.Disposable {
  private readonly change = new vscode.EventEmitter<void>();
  readonly onDidChange = this.change.event;
  private review?: Review;
  private busy = false;

  constructor(private readonly session: ReviewSession, private readonly commands: HunkCommands) {}

  async startPending(): Promise<void> {
    if (this.busy) { return; }
    await this.session.flushCodexChanges();
    const keys = new Set(this.session.diffs.getObservations().map((file) => JSON.stringify([file.sessionId, file.externalTurnId])));
    for (const file of this.session.diffs.getAll()) {
      for (const hunk of file.hunks) {
        const owners = this.session.turnAttribution.get(hunk);
        if (owners?.size === 1) { for (const owner of owners) { if (owner) { keys.add(owner); } } }
      }
    }
    const turns = this.session.agentSessions.getSessions().flatMap((session) => {
      const times = new Map<string, number>();
      for (const event of session.events) {
        if (event.externalTurnId && !times.has(event.externalTurnId)) { times.set(event.externalTurnId, event.timestamp); }
      }
      return [...times].map(([externalTurnId, time], index) => ({
        sessionId: session.id, externalTurnId, turnNumber: index + 1, time,
        label: localize(`Turn ${index + 1}`, `第 ${index + 1} 轮`),
        description: `${session.title} · ${new Date(time).toLocaleTimeString()}`,
      })).filter((turn) => keys.has(JSON.stringify([session.id, turn.externalTurnId])));
    }).sort((a, b) => b.time - a.time);
    if (!turns.length) {
      void vscode.window.showInformationMessage(localize("Review these files individually. They have no single pending turn.", "这些待审项没有可单独审查的轮次，可点击文件旁的「对比」逐项查看。"));
      return;
    }
    const turn = turns.length === 1 ? turns[0] : await vscode.window.showQuickPick(turns, {
      title: localize("Select a turn to review", "选择要审查的轮次"),
    });
    if (turn) { await this.start(turn); }
  }

  async start(item?: Turn): Promise<void> {
    if (!item?.externalTurnId || this.busy) { return; }
    this.stop();
    const review: Review = {
      key: JSON.stringify([item.sessionId, item.externalTurnId]), number: item.turnNumber, skipped: [], skippedFiles: new Set(), remaining: 0,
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
    return { key: JSON.stringify([review.key, id]), uri, file: !!review.file, title: this.title(review) };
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
    const shared = mixed ? localize(` ${mixed} cross-turn change(s) remain in Agent Changes.`, ` 有 ${mixed} 处跨轮合并的变更，请在“Agent 变更”中审查。`) : "";
    const files = this.session.diffs.getObservations().filter((file) =>
      JSON.stringify([file.sessionId, file.externalTurnId]) === review.key && !review.skippedFiles.has(file.id))
      .sort((a, b) => a.payload.uri.localeCompare(b.payload.uri));
    if (!pending.length && files.length) {
      review.current = undefined;
      review.file = files[0];
      review.remaining = files.length;
      this.refresh();
      await vscode.commands.executeCommand("cursorForgery.openObservedFile", review.file.payload.uri, review.file.id);
      return;
    }
    if (!pending.length) {
      this.stop();
      const message = starting ? localize("No pending changes to review for this turn.", "本轮没有可单独审查的待处理变更。")
        : localize(`Turn review finished. Skipped: ${review.skipped.length + review.skippedFiles.size}.`, `本轮导航结束，已跳过 ${review.skipped.length + review.skippedFiles.size} 处。`);
      void vscode.window.showInformationMessage(message + shared);
      return;
    }
    if (starting && mixed) { void vscode.window.showInformationMessage(shared.trim()); }
    review.file = undefined;
    review.current = pending[0];
    review.remaining = pending.length + files.length;
    this.refresh();
    await this.commands.openHunk(review.current.uri, review.current.id);
  }

  private title(review: Review): string {
    return localize(`Review turn ${review.number} · ${review.remaining} remaining`, `审查第 ${review.number} 轮 · 剩余 ${review.remaining} 处`);
  }

  refresh(): void { this.change.fire(); }

  stop(): void {
    this.review = undefined;
    this.change.fire();
  }

  dispose(): void { this.change.dispose(); }
}
