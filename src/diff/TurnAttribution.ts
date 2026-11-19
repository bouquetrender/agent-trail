import type { DiffHunk } from "../model";

// Offsets on the current side survive accepting earlier hunks into the baseline.
interface AttributedHunk {
  hunk: DiffHunk;
  turns: ReadonlySet<string | undefined>;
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

  get(hunk: DiffHunk): ReadonlySet<string | undefined> | undefined {
    const entry = this.files.get(hunk.uri)?.get(hunk.currentStartOffset);
    return entry && sameChange(entry.hunk, hunk) ? entry.turns : undefined;
  }

  record(uri: string, previous: readonly DiffHunk[], patch: readonly DiffHunk[], current: readonly DiffHunk[], turn: string): void {
    const entries = new Map<number, AttributedHunk>();
    for (const hunk of current) {
      const turns = new Set<string | undefined>();
      // The old and new cumulative diffs share a baseline. The patch and the
      // new cumulative diff share the resulting document.
      for (const old of previous) {
        if (overlaps(hunk.baselineStartOffset, hunk.baselineEndOffset, old.baselineStartOffset, old.baselineEndOffset)) {
          for (const owner of this.get(old) ?? [undefined]) { turns.add(owner); }
        }
      }
      if (patch.some((edit) => overlaps(hunk.currentStartOffset, hunk.currentEndOffset, edit.currentStartOffset, edit.currentEndOffset))) {
        turns.add(turn);
      }
      entries.set(hunk.currentStartOffset, { hunk, turns });
    }
    this.files.set(uri, entries);
  }

  afterReject(uri: string, previous: readonly DiffHunk[], current: readonly DiffHunk[]): void {
    // Rejection preserves the baseline coordinates of every surviving change.
    const entries = new Map<number, AttributedHunk>();
    const byBaselineOffset = new Map(previous.map((hunk) => [hunk.baselineStartOffset, hunk]));
    for (const hunk of current) {
      const old = byBaselineOffset.get(hunk.baselineStartOffset);
      const turns = old && sameChange(old, hunk) && this.get(old);
      if (turns) { entries.set(hunk.currentStartOffset, { hunk, turns }); }
    }
    this.files.set(uri, entries);
  }

  forget(uri: string): void { this.files.delete(uri); }
  clear(): void { this.files.clear(); }
}
