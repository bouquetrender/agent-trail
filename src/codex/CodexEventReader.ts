import { execFile } from "child_process";
import { randomUUID } from "crypto";
import { promises as fs } from "fs";
import * as path from "path";
import { eventDirectory } from "./CodexHookSetup";
import { isHookEvent, isMissing, isWithin, reviewExcludedDirectories } from "./hook";
import type { CodexHookEvent } from "./hook";

async function ignoredReviewPaths(workspace: string, events: readonly CodexHookEvent[]): Promise<Set<string>> {
  const ignored = new Set<string>();
  const candidates = new Set<string>();
  for (const event of events) {
    const paths = [...event.files, ...(event.observed ?? []), ...event.patches, ...(event.reviewNotes ?? [])];
    for (const file of paths) {
      const relative = path.relative(workspace, file.path);
      if (relative.split(path.sep).some((part) => reviewExcludedDirectories.includes(part))) {
        ignored.add(file.path);
      } else {
        candidates.add(file.path);
      }
    }
  }
  if (!candidates.size) { return ignored; }

  // Check the whole inbox batch once. Git handles tracked files, nested rules and negations.
  const input = [...candidates].join("\0") + "\0";
  const output = await new Promise<string>((resolve) => {
    const git = execFile("git", ["check-ignore", "-z", "--stdin"], {
      cwd: workspace, maxBuffer: Buffer.byteLength(input),
    }, (error, stdout) => resolve(error ? "" : stdout));
    // Git can exit before consuming stdin, e.g. outside a repository.
    git.stdin?.on("error", () => {});
    git.stdin?.end(input);
  });
  for (const filename of output.split("\0")) {
    if (filename) { ignored.add(path.normalize(filename)); }
  }
  return ignored;
}

export class CodexEventReader {
  private readonly inbox: string;
  private timer: NodeJS.Timeout | undefined;
  private pending: Promise<void> = Promise.resolve();
  private disposed = false;
  private failed = false;

  constructor(
    storage: string,
    private readonly workspace: string,
    private readonly receive: (event: CodexHookEvent) => void,
    private readonly reportError: (error: unknown) => void,
  ) {
    this.inbox = path.join(eventDirectory(storage, workspace), randomUUID());
  }

  async start(): Promise<void> {
    this.pending = fs.mkdir(this.inbox, { recursive: true, mode: 0o700 }).then(() => this.poll());
    await this.pending;
    if (!this.disposed) {
      this.timer = setInterval(() => {
        this.pending = this.pending.then(() => this.poll()).catch((error: unknown) => {
          if (!this.failed && !this.disposed) { this.reportError(error); }
          this.failed = true;
        });
      }, 500);
    }
  }

  private async poll(): Promise<void> {
    if (this.disposed) { return; }
    const temporaryLease = path.join(this.inbox, "lease.tmp");
    await fs.writeFile(temporaryLease, JSON.stringify({ expiresAt: Date.now() + 10_000 }));
    await fs.rename(temporaryLease, path.join(this.inbox, "lease.json"));
    const entries: { filename: string; event: CodexHookEvent }[] = [];
    for (const name of await fs.readdir(this.inbox)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) { continue; }
      const filename = path.join(this.inbox, name);
      try {
        const value: unknown = JSON.parse(await fs.readFile(filename, "utf8"));
        if (!isHookEvent(value) || value.workspace !== this.workspace ||
            (!isWithin(this.workspace, value.cwd) && !(value.sessionCwd && isWithin(this.workspace, value.sessionCwd)))) {
          throw new Error(`Invalid Codex event: ${name}`);
        }
        entries.push({ filename, event: value });
      } catch (error) {
        this.reportError(error);
        await fs.unlink(filename).catch((unlinkError: unknown) => {
          if (!isMissing(unlinkError)) { throw unlinkError; }
        });
      }
    }
    const order = { "turn-start": -1, requested: 0, completed: 1, "turn-end": 2, "session-end": 3 };
    entries.sort((a, b) => a.event.timestamp - b.event.timestamp || order[a.event.phase] - order[b.event.phase]);
    const ignored = await ignoredReviewPaths(this.workspace, entries.map((entry) => entry.event));
    const included = (file: { path: string }) => !ignored.has(file.path);
    for (const { filename, event } of entries) {
      if (!this.disposed) {
        this.receive({
          ...event,
          files: event.files.filter(included),
          patches: event.patches.filter(included),
          observed: event.observed?.filter(included),
          reviewNotes: event.reviewNotes?.filter(included),
        });
      }
      await fs.unlink(filename);
    }
    this.failed = false;
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) { clearInterval(this.timer); }
    void this.pending.then(() => fs.rm(this.inbox, { recursive: true, force: true })).catch(this.reportError);
  }
}
