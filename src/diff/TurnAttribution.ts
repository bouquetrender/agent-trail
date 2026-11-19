import type { DiffHunk } from "../model";

// Offsets on the current side survive accepting earlier hunks into the baseline.
interface AttributedHunk {
  hunk: DiffHunk;
  turns: ReadonlySet<string | undefined>;
  eventIds: ReadonlySet<string>;
}

function sameChange(a: DiffHunk, b: DiffHunk): boolean {
  return a.baselineText === b.baselineText && a.currentText === b.currentText;
}

function overlaps(a: number, b: number, c: number, d: number): boolean {
  if (a === b) { return c <= a && a <= d; }
  if (c === d) { return a <= c && c <= b; }
  return a < d && c < b;
}

export class TurnAttribution {
  private readonly files = new Map<string, Map<number, AttributedHunk>>();

  private entry(hunk: DiffHunk): AttributedHunk | undefined {
    const entry = this.files.get(hunk.uri)?.get(hunk.currentStartOffset);
    return entry && sameChange(entry.hunk, hunk) ? entry : undefined;
  }

  get(hunk: DiffHunk): ReadonlySet<string | undefined> | undefined {
    return this.entry(hunk)?.turns;
  }

  fileEvents(uri: string): Set<string> {
    const ids = new Set<string>();
    for (const entry of this.files.get(uri)?.values() ?? []) {
      for (const id of entry.eventIds) { ids.add(id); }
    }
    return ids;
  }

  private replace(uri: string, entries: Map<number, AttributedHunk>): Set<string> {
    const removed = this.fileEvents(uri);
    this.files.set(uri, entries);
    for (const entry of entries.values()) {
      for (const id of entry.eventIds) { removed.delete(id); }
    }
    return removed;
  }

  record(uri: string, previous: readonly DiffHunk[], patch: readonly DiffHunk[], current: readonly DiffHunk[], turn: string, eventId: string): Set<string> {
    const entries = new Map<number, AttributedHunk>();
    for (const hunk of current) {
      const turns = new Set<string | undefined>();
      const eventIds = new Set<string>();
      // The old and new cumulative diffs share a baseline. The patch and the
      // new cumulative diff share the resulting document.
      for (const old of previous) {
        if (overlaps(hunk.baselineStartOffset, hunk.baselineEndOffset, old.baselineStartOffset, old.baselineEndOffset)) {
          const entry = this.entry(old);
          for (const owner of entry?.turns ?? [undefined]) { turns.add(owner); }
          for (const id of entry?.eventIds ?? []) { eventIds.add(id); }
        }
      }
      if (patch.some((edit) => overlaps(hunk.currentStartOffset, hunk.currentEndOffset, edit.currentStartOffset, edit.currentEndOffset))) {
        turns.add(turn);
        eventIds.add(eventId);
      }
      entries.set(hunk.currentStartOffset, { hunk, turns, eventIds });
    }
    return this.replace(uri, entries);
  }

  afterAccept(uri: string, current: readonly DiffHunk[]): Set<string> {
    const entries = new Map<number, AttributedHunk>();
    for (const hunk of current) {
      const entry = this.entry(hunk);
      if (entry) { entries.set(hunk.currentStartOffset, { ...entry, hunk }); }
    }
    return this.replace(uri, entries);
  }

  afterReject(uri: string, previous: readonly DiffHunk[], current: readonly DiffHunk[]): Set<string> {
    // Rejection preserves the baseline coordinates of every surviving change.
    const entries = new Map<number, AttributedHunk>();
    const byBaselineOffset = new Map(previous.map((hunk) => [hunk.baselineStartOffset, hunk]));
    for (const hunk of current) {
      const old = byBaselineOffset.get(hunk.baselineStartOffset);
      const entry = old && sameChange(old, hunk) && this.entry(old);
      if (entry) { entries.set(hunk.currentStartOffset, { ...entry, hunk }); }
    }
    return this.replace(uri, entries);
  }

  forget(uri: string): void { this.files.delete(uri); }
  clear(): void { this.files.clear(); }
}
