import { pathToFileURL } from "url";
import type { AgentEvent, FileReviewStatus } from "../session/AgentSession";
import type { SessionManager } from "../session/SessionManager";
import type { CodexHookEvent, CodexPatch, PatchReviewNote } from "./hook";

export class CodexEventCollector {
  private recordingSince: number | undefined;
  private lastEventAt: number | undefined;
  private readonly sessions = new Map<string, string>();
  private readonly requests = new Map<string, CodexHookEvent>();
  private readonly seen = new Set<string>();

  constructor(
    private readonly manager: SessionManager,
    private readonly confirmPatch: (patch: CodexPatch, fileEvent: AgentEvent) => void = () => {},
    private readonly fileUri: (filename: string) => string = (filename) => pathToFileURL(filename).toString(),
    private readonly observeFile: (file: AgentEvent) => void = () => {},
  ) {}

  startRecording(timestamp = Date.now()): void {
    this.stopRecording();
    this.recordingSince = timestamp;
    this.lastEventAt = undefined;
    this.sessions.clear();
    this.requests.clear();
    this.seen.clear();
  }

  stopRecording(): void {
    this.recordingSince = undefined;
    this.manager.endAllSessions();
    this.requests.clear();
  }

  getRecordingStatus(): { recording: boolean; lastEventAt: number | undefined } {
    return { recording: this.recordingSince !== undefined, lastEventAt: this.lastEventAt };
  }

  private alreadySeen(key: string): boolean {
    if (this.seen.has(key)) { return true; }
    this.seen.add(key);
    return false;
  }

  accept(event: CodexHookEvent): void {
    if (this.recordingSince === undefined || event.timestamp < this.recordingSince || this.alreadySeen(JSON.stringify([event.workspace, event.id]))) {
      return;
    }
    if (event.phase === "turn-start") { return; }
    let sessionId = this.sessions.get(event.sessionId);
    if (event.phase === "session-end") {
      if (sessionId) {
        this.lastEventAt = Math.max(this.lastEventAt ?? event.timestamp, event.timestamp);
        this.manager.endSession("", sessionId);
      }
      this.sessions.delete(event.sessionId);
      for (const [key, request] of this.requests) {
        if (request.sessionId === event.sessionId) { this.requests.delete(key); }
      }
      return;
    }
    const key = JSON.stringify([event.workspace, event.sessionId, event.turnId, event.callId]);
    // A result without its request may belong to a previous review/recording interval.
    if (event.phase === "completed" && !this.requests.has(key)) {
      return;
    }
    if (event.phase === "turn-end" && (event.observedSince === undefined ||
        event.observedSince < this.recordingSince)) { return; }
    if (event.phase === "turn-end" && !sessionId && !event.observed?.length) { return; }
    if (!sessionId) {
      sessionId = this.manager.startSession({
        title: `Codex · ${event.sessionId.slice(0, 8)}`,
        agent: "Codex",
        provider: "OpenAI",
        externalSessionId: event.sessionId,
        startedAt: event.timestamp,
      }).id;
      this.sessions.set(event.sessionId, sessionId);
    }
    const session = this.manager.getSession(sessionId);
    if (session?.status !== "active") {
      return;
    }
    this.lastEventAt = Math.max(this.lastEventAt ?? event.timestamp, event.timestamp);
    if (event.phase === "requested") { this.requests.set(key, event); }
    const metadata = {
      source: "codex-hook",
      confidence: "reported" as const,
      timestamp: Math.max(event.timestamp, session.startedAt),
      externalCallId: event.callId,
      externalTurnId: event.turnId,
    };
    if (event.phase === "turn-end" || event.phase === "completed") {
      const reported = new Set(event.files.map((file) => file.path));
      for (const file of event.observed ?? []) {
        if (reported.has(file.path) || this.alreadySeen(JSON.stringify([event.id, "file", file.path]))) { continue; }
        const recorded = this.manager.recordEvent({
          ...metadata, confidence: "inferred",
          type: file.kind === "A" ? "file-created" : file.kind === "D" ? "file-deleted" : "file-modified",
          payload: { uri: this.fileUri(file.path), review: "observed-write" },
        }, sessionId);
        if (recorded) { this.observeFile(recorded); }
      }
      if (event.phase === "turn-end") {
        for (const [id, request] of this.requests) {
          if (request.workspace === event.workspace && request.sessionId === event.sessionId &&
              request.turnId === event.turnId) { this.requests.delete(id); }
        }
        return;
      }
    }
    if (!this.alreadySeen(event.id)) {
      this.manager.recordEvent({
        ...metadata,
        type: "tool-call",
        payload: {
          tool: event.tool,
          phase: event.phase,
          command: event.command,
          cwd: event.cwd,
          outcome: event.outcome,
          exitCode: event.exitCode,
          durationMs: event.durationMs,
        },
      }, sessionId);
    }
    if (event.phase === "completed") {
      const request = this.requests.get(key);
      this.requests.delete(key);
      if (event.tool === "apply_patch" && request?.tool === "apply_patch" && event.outcome === "succeeded") {
        for (const file of event.files) {
          if (this.alreadySeen(JSON.stringify([event.id, "file", file.path]))) { continue; }
          const patch = request.patches.find((item) => item.path === file.path && item.kind === file.kind);
          const note = request.reviewNotes?.find((item) => item.path === file.path);
          const recorded = this.manager.recordEvent({
            ...metadata,
            type: file.kind === "A" ? "file-created" : file.kind === "D" ? "file-deleted" : "file-modified",
            payload: { uri: this.fileUri(file.path), review: initialReview(file, patch, note) },
          }, sessionId);
          if (recorded && (file.kind !== "M" || !patch || file.content === undefined || patch.after !== file.content)) {
            this.observeFile(recorded);
          }
          if (recorded && patch && file.content !== undefined && patch.after === file.content) {
            this.confirmPatch(patch, recorded);
          }
        }
      }
    }
  }
}

function initialReview(file: CodexHookEvent["files"][number], patch?: CodexPatch, note?: PatchReviewNote): FileReviewStatus {
  if (note?.reason === "rename" && (!patch || file.kind !== "M")) { return "rename"; }
  if (file.kind === "A") { return "added"; }
  if (file.kind === "D") { return "deleted"; }
  if (!patch && note) { return note.reason; }
  if (file.content == null) { return "missing-snapshot"; }
  if (!patch) { return "unverified-patch"; }
  return patch.after === file.content ? "checking" : "snapshot-mismatch";
}
