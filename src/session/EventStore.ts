import { EventEmitter } from "events";
import type { AgentEvent, FileReviewStatus } from "./AgentSession";

export class EventStore {
  private readonly events = new Map<string, AgentEvent[]>();
  private readonly reviews = new Map<string, FileReviewStatus>();
  private readonly changeEmitter = new EventEmitter();

  readonly onDidChange = (listener: () => void): { dispose(): void } => {
    this.changeEmitter.on("change", listener);
    return { dispose: () => this.changeEmitter.off("change", listener) };
  };

  append(event: AgentEvent): void {
    const events = this.events.get(event.sessionId) ?? [];
    // Payloads contain only primitive values and are immutable event data.
    Object.freeze(event.payload);
    const snapshot = Object.freeze({ ...event });
    events.push(snapshot);
    this.events.set(event.sessionId, events);
    if ("review" in event.payload && event.payload.review) {
      this.reviews.set(event.id, event.payload.review);
    }
    this.changeEmitter.emit("change");
  }

  getFileReview(id: string): FileReviewStatus | undefined {
    return this.reviews.get(id);
  }

  setFileReview(ids: Iterable<string>, review: FileReviewStatus): void {
    let changed = false;
    for (const id of ids) {
      const previous = this.reviews.get(id);
      if (!previous || previous === review) { continue; }
      // A reset closes pending work. Keep the recorded cause for already invalidated files.
      if (review === "reset" && previous !== "pending" && previous !== "checking") { continue; }
      this.reviews.set(id, review);
      changed = true;
    }
    if (changed) { this.changeEmitter.emit("change"); }
  }

  getEvents(sessionId: string): readonly AgentEvent[] {
    return Object.freeze(
      [...(this.events.get(sessionId) ?? [])].sort(
        (a, b) => a.timestamp - b.timestamp,
      ),
    );
  }

  dispose(): void {
    this.events.clear();
    this.reviews.clear();
    this.changeEmitter.removeAllListeners();
  }
}
