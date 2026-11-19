import * as vscode from "vscode";
import { promises as fs } from "fs";
import * as path from "path";
import { localize } from "../localize";
import { DiffService } from "../diff/DiffService";
import { computeHunks } from "../diff/computeHunks";
import { TurnAttribution } from "../diff/TurnAttribution";
import type { BaselineStore } from "./BaselineStore";
import type { FileReviewStatus } from "./AgentSession";
import { EventStore } from "./EventStore";
import { FileChangeCollector } from "./FileChangeCollector";
import { GitBranchWatcher } from "./GitBranchWatcher";
import { SessionManager } from "./SessionManager";
import { CodexEventCollector } from "../codex/CodexEventCollector";
import type { CodexPatch } from "../codex/hook";
import { isWithin } from "../codex/hook";

const WATCH_DEBOUNCE_MS = 250;
const DOCUMENT_ORIGIN_DELAY_MS = 100;
const EXTERNAL_CHANGE_WINDOW_MS = 500;

export type ReviewSessionState = "inactive" | "capturing" | "ready";

export class ReviewSession implements vscode.Disposable {
  readonly turnAttribution = new TurnAttribution();
  readonly codexEvents: CodexEventCollector;
  private readonly collector: FileChangeCollector;
  private readonly branchWatcher: GitBranchWatcher;
  private branchWatching: Promise<void> | undefined;
  private starting: Promise<{ fileCount: number; kind: "git" | "memory" }> | undefined;
  private restartRequested = false;
  private disposed = false;
  private generation = 0;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly userEditTimers = new Map<string, NodeJS.Timeout>();
  private readonly documentOriginTimers = new Map<string, NodeJS.Timeout>();
  private readonly pendingUserEdits = new Set<string>();
  private readonly internalEdits = new Set<string>();
  private readonly externalChangeTimes = new Map<string, number>();
  private readonly confirmedContents = new Map<string, string>();
  private pendingCodexChanges: Promise<void> = Promise.resolve();
  private workspaceRoots: { path: string; uri: vscode.Uri }[] = [];
  private readonly baselineChangeEmitter = new vscode.EventEmitter<vscode.Uri | undefined>();
  private readonly documentChangeSubscription: vscode.Disposable;
  private active = false;
  private state: ReviewSessionState = "inactive";
  private readonly stateChangeEmitter = new vscode.EventEmitter<ReviewSessionState>();

  readonly onDidAdvanceBaseline = this.baselineChangeEmitter.event;
  readonly onDidChangeState = this.stateChangeEmitter.event;

  constructor(
    private readonly baselineStore: BaselineStore,
    readonly diffs: DiffService,
    readonly agentSessions = new SessionManager(new EventStore()),
  ) {
    this.codexEvents = new CodexEventCollector(agentSessions, (patch, fileEvent) => {
      const generation = this.generation;
      this.pendingCodexChanges = this.pendingCodexChanges
        .then(async () => {
          await this.confirmCodexChange(patch, generation, JSON.stringify([fileEvent.sessionId, fileEvent.externalTurnId]), fileEvent.id);
          const status = this.agentSessions.getFileReview(fileEvent);
          if (generation === this.generation && status && ["no-baseline", "unsaved", "unavailable", "content-changed"].includes(status)) {
            this.diffs.recordObservation(fileEvent);
          }
        })
        .catch((error: unknown) => {
          this.agentSessions.setFileReview([fileEvent.id], generation === this.generation ? "unavailable" : "reset");
          if (generation === this.generation) { this.diffs.recordObservation(fileEvent); }
          const message = error instanceof Error ? error.message : String(error);
          void vscode.window.showErrorMessage(localize(`AgentTrail could not record a Codex change: ${message}`, `无法记录 Codex 变更：${message}`));
        });
    }, (filename) => (this.workspaceUri(filename) ?? vscode.Uri.file(filename)).toString(),
    (event) => this.diffs.recordObservation(event));
    this.collector = new FileChangeCollector((uri) => this.handleFileSystemChange(uri));
    this.documentChangeSubscription = vscode.workspace.onDidChangeTextDocument(
      (event) => this.handleDocumentChange(event),
    );
    this.branchWatcher = new GitBranchWatcher(
      () => {
        this.restartRequested = true;
        void this.start().catch((error) => this.reportBranchError(error));
      },
      (error) => this.reportBranchError(error),
    );
  }

  isActive(): boolean {
    return this.active;
  }

  getState(): ReviewSessionState {
    return this.state;
  }

  start(
    report?: (message: string) => void,
  ): Promise<{ fileCount: number; kind: "git" | "memory" }> {
    if (!this.starting) {
      this.starting = this.captureBaseline(report).finally(() => {
        this.starting = undefined;
      });
    }
    return this.starting;
  }

  private async captureBaseline(
    report?: (message: string) => void,
  ): Promise<{ fileCount: number; kind: "git" | "memory" }> {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders?.length) {
      throw new Error(localize("Open a workspace folder before starting an AgentTrail session.", "请先打开工作区文件夹，再开始审查会话。"));
    }

    this.codexEvents.stopRecording();
    const stopping = this.collector.stop();
    this.stopWatcher();
    this.setState("capturing");
    this.diffs.clear();
    try {
      await stopping;
      await this.pendingCodexChanges;
      this.workspaceRoots = await Promise.all(folders.filter((folder) => folder.uri.scheme === "file")
        .map(async (folder) => ({ path: await fs.realpath(folder.uri.fsPath), uri: folder.uri })));
      this.branchWatching ??= this.branchWatcher.start(
        folders.filter((folder) => folder.uri.scheme === "file")
          .map((folder) => folder.uri.fsPath),
      );
      await this.branchWatching;
      do {
        this.restartRequested = false;
        this.diffs.clear();
        await this.baselineStore.capture({ report });
        await Promise.all(
          vscode.workspace.textDocuments
            .filter(
              (document) =>
                document.uri.scheme === "file" &&
                document.isDirty &&
                this.baselineStore.has(document.uri),
            )
            .map((document) =>
              this.baselineStore.set(document.uri, document.getText()),
            ),
        );
      } while (this.restartRequested && !this.disposed);
      if (this.disposed) {
        this.baselineStore.clear();
        return { fileCount: 0, kind: this.baselineStore.kind };
      }
      this.baselineChangeEmitter.fire(undefined);
      report?.(localize("Starting filesystem watcher…", "正在开始监听文件变化…"));
      this.codexEvents.startRecording();
      this.collector.start();
      this.active = true;
      this.setState("ready");
      return {
        fileCount: this.baselineStore.uris().length,
        kind: this.baselineStore.kind,
      };
    } catch (error) {
      await this.collector.stop();
      this.stopWatcher();
      throw error;
    }
  }

  async recompute(uri: vscode.Uri): Promise<void> {
    const key = uri.toString();
    const content = this.confirmedContents.get(key);
    if (this.active && this.baselineStore.has(uri) && content !== undefined) {
      const generation = this.generation;
      const result = await this.diffs.recompute(uri, content);
      if (result && generation === this.generation && content === this.confirmedContents.get(key)) {
        const events = this.turnAttribution.fileEvents(key);
        this.agentSessions.setFileReview(events, result);
        const observation = this.diffs.getPendingObservation(key);
        if (observation && (result === "pending" || result === "no-change") &&
            (events.has(observation.id) || this.agentSessions.getFileReview(observation) === "superseded")) {
          // A later verified patch can cover an earlier file-level fallback.
          this.diffs.removeObservation(observation);
        }
      }
    } else {
      this.diffs.removePending(uri);
    }
  }

  async flushCodexChanges(): Promise<void> {
    await this.pendingCodexChanges;
  }

  private forgetFile(key: string, reason: FileReviewStatus): void {
    this.agentSessions.setFileReview(this.turnAttribution.fileEvents(key), reason);
    this.turnAttribution.forget(key);
  }

  markFileReviewed(uri: string, eventId: string): void {
    if (this.diffs.dismissObservation(uri, eventId)) {
      this.agentSessions.setFileReview([eventId], "reviewed");
    }
  }

  async acceptBaseline(uri: vscode.Uri, baseline: string): Promise<void> {
    const generation = this.generation;
    await this.baselineStore.set(uri, baseline);
    const key = uri.toString();
    const content = this.confirmedContents.get(key);
    if (generation === this.generation && content !== undefined) {
      const remaining = computeHunks(key, baseline, content);
      this.agentSessions.setFileReview(this.turnAttribution.afterAccept(key, remaining), "reviewed");
    }
  }

  private async confirmCodexChange(patch: CodexPatch, generation: number, turn: string, eventId: string): Promise<void> {
    const status = (reason: FileReviewStatus) => this.agentSessions.setFileReview([eventId], reason);
    if (!this.active || generation !== this.generation) { return status("reset"); }
    const uri = this.workspaceUri(patch.path);
    if (!uri) { return status("no-baseline"); }
    const key = uri.toString();
    if (patch.kind !== "M") {
      this.forgetFile(key, "superseded");
      this.confirmedContents.delete(key);
      this.diffs.recordWholeFileChange(uri, patch.kind === "A" ? "added" : "deleted");
      return;
    }
    if (!this.baselineStore.has(uri)) { return status("no-baseline"); }
    if (patch.before === null || patch.after === null) { return status("unverified-patch"); }
    const patchHunks = this.diffs.recordConfirmedChange(uri, patch.before, patch.after);
    const document = await vscode.workspace.openTextDocument(uri);
    if (generation !== this.generation) { return status("reset"); }
    if (document.isDirty) { return status("unsaved"); }
    // Absorb unreported edits before this operation; never offer to reject them as Codex changes.
    let baseline: string | undefined;
    if (this.confirmedContents.get(key) !== patch.before) {
      this.forgetFile(key, "content-changed");
      await this.baselineStore.set(uri, patch.before);
      if (generation !== this.generation) { return status("reset"); }
      this.baselineChangeEmitter.fire(uri);
      baseline = patch.before;
    } else {
      baseline = await this.baselineStore.get(uri);
    }
    if (generation !== this.generation) { return status("reset"); }
    if (baseline === undefined) { return status("no-baseline"); }
    const previous = computeHunks(key, baseline, patch.before);
    const current = baseline === patch.before ? patchHunks : computeHunks(key, baseline, patch.after);
    const removed = this.turnAttribution.record(key, previous, patchHunks, current, turn, eventId);
    this.agentSessions.setFileReview(removed, "superseded");
    if (!this.turnAttribution.fileEvents(key).has(eventId)) { status("no-change"); }
    this.confirmedContents.set(key, patch.after);
    await this.recompute(uri);
  }

  private workspaceUri(filename: string): vscode.Uri | undefined {
    const root = this.workspaceRoots.find((folder) => isWithin(folder.path, filename));
    return root ? vscode.Uri.joinPath(root.uri, ...path.relative(root.path, filename).split(path.sep)) : undefined;
  }

  async applyReviewEdit(
    edit: vscode.WorkspaceEdit,
    uris: readonly vscode.Uri[],
  ): Promise<boolean> {
    const keys = uris.map((uri) => uri.toString());
    const previous = uris.map((uri) => this.diffs.get(uri)?.hunks ?? []);
    const generation = this.generation;
    keys.forEach((key) => this.internalEdits.add(key));
    try {
      const applied = await vscode.workspace.applyEdit(edit);
      if (applied) {
        for (const [index, uri] of uris.entries()) {
          const document = await vscode.workspace.openTextDocument(uri);
          const baseline = await this.baselineStore.get(uri);
          if (generation !== this.generation) { break; }
          const key = uri.toString();
          const content = document.getText();
          const remaining = baseline === undefined ? [] : computeHunks(key, baseline, content);
          this.agentSessions.setFileReview(this.turnAttribution.afterReject(key, previous[index], remaining), "reviewed");
          this.confirmedContents.set(key, content);
        }
      }
      return applied;
    } finally {
      keys.forEach((key) => this.internalEdits.delete(key));
    }
  }

  async endAgentSession(): Promise<void> {
    this.codexEvents.stopRecording();
    await this.pendingCodexChanges;
  }

  dispose(): void {
    this.disposed = true;
    this.branchWatcher.dispose();
    this.collector.dispose();
    this.codexEvents.stopRecording();
    this.stopWatcher();
    this.agentSessions.dispose();
    this.documentChangeSubscription.dispose();
    this.baselineChangeEmitter.dispose();
    this.stateChangeEmitter.dispose();
    this.diffs.dispose();
    this.baselineStore.clear();
  }

  private scheduleRecompute(uri: vscode.Uri): void {
    if (!this.active || !this.baselineStore.has(uri)) {
      return;
    }

    const key = uri.toString();
    if (this.pendingUserEdits.has(key)) {
      return;
    }
    const existing = this.timers.get(key);
    if (existing) {
      clearTimeout(existing);
    }
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        void this.recompute(uri);
      }, WATCH_DEBOUNCE_MS),
    );
  }

  private handleFileSystemChange(uri: vscode.Uri): void {
    this.externalChangeTimes.set(uri.toString(), Date.now());
    this.agentSessions.setFileReview(this.turnAttribution.fileEvents(uri.toString()), "checking");
    this.diffs.removePending(uri);
    this.scheduleRecompute(uri);
  }

  private handleDocumentChange(event: vscode.TextDocumentChangeEvent): void {
    const { document } = event;
    const key = document.uri.toString();
    if (
      !this.active ||
      document.uri.scheme !== "file" ||
      event.contentChanges.length === 0 ||
      !this.baselineStore.has(document.uri) ||
      this.internalEdits.has(key)
    ) {
      return;
    }

    this.agentSessions.setFileReview(this.turnAttribution.fileEvents(key), "checking");
    this.diffs.removePending(document.uri);
    const existing = this.documentOriginTimers.get(key);
    if (existing) {
      clearTimeout(existing);
    }
    this.documentOriginTimers.set(
      key,
      setTimeout(() => {
        this.documentOriginTimers.delete(key);
        const externalChangeAt = this.externalChangeTimes.get(key);
        const isRecentExternalChange =
          externalChangeAt !== undefined &&
          Date.now() - externalChangeAt <= EXTERNAL_CHANGE_WINDOW_MS;
        if (
          this.active &&
          !this.internalEdits.has(key) &&
          (document.isDirty || !isRecentExternalChange)
        ) {
          this.scheduleUserBaselineAdvance(document);
        }
      }, DOCUMENT_ORIGIN_DELAY_MS),
    );
  }

  private scheduleUserBaselineAdvance(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    this.pendingUserEdits.add(key);
    const existing = this.userEditTimers.get(key);
    if (existing) {
      clearTimeout(existing);
    }
    this.userEditTimers.set(
      key,
      setTimeout(() => {
        this.userEditTimers.delete(key);
        void this.advanceBaselineForUserEdit(document).catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          void vscode.window.showErrorMessage(
            localize(`AgentTrail could not record the user edit: ${message}`, `无法记录用户编辑：${message}`),
          );
        });
      }, 100),
    );
  }

  private async advanceBaselineForUserEdit(
    document: vscode.TextDocument,
  ): Promise<void> {
    const key = document.uri.toString();
    const generation = this.generation;
    try {
      if (!this.active || !this.baselineStore.has(document.uri)) {
        return;
      }
      await this.baselineStore.set(document.uri, document.getText());
      if (generation !== this.generation) {
        return;
      }
      this.baselineChangeEmitter.fire(document.uri);
      this.forgetFile(key, "editor-baseline");
      this.confirmedContents.delete(key);
      this.diffs.removePending(document.uri);
    } finally {
      if (generation === this.generation) {
        this.pendingUserEdits.delete(key);
      }
    }
  }

  private stopWatcher(): void {
    this.generation++;
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    for (const timer of this.userEditTimers.values()) {
      clearTimeout(timer);
    }
    this.userEditTimers.clear();
    for (const timer of this.documentOriginTimers.values()) {
      clearTimeout(timer);
    }
    this.documentOriginTimers.clear();
    this.pendingUserEdits.clear();
    this.internalEdits.clear();
    this.externalChangeTimes.clear();
    for (const key of this.confirmedContents.keys()) {
      this.agentSessions.setFileReview(this.turnAttribution.fileEvents(key), "reset");
    }
    this.turnAttribution.clear();
    this.confirmedContents.clear();
    this.active = false;
    this.setState("inactive");
  }

  private setState(state: ReviewSessionState): void {
    this.state = state;
    this.stateChangeEmitter.fire(state);
  }

  private reportBranchError(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    void vscode.window.showErrorMessage(
      localize(`AgentTrail could not restart after a Git branch change: ${message}`, `切换 Git 分支后无法重新开始审查：${message}`),
    );
  }
}
