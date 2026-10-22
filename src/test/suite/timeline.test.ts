import * as assert from "assert";
import * as vscode from "vscode";
import { EventStore } from "../../session/EventStore";
import { SessionManager } from "../../session/SessionManager";
import { AgentEventItem, AgentTurnItem, SessionTimelineProvider } from "../../ui/SessionTimelineProvider";

suite("Session timeline grouping", () => {
  test("shows interleaved calls and file events as chronological leaves with stable IDs", () => {
    const sessions = new SessionManager(new EventStore(), () => 1_000);
    const timeline = new SessionTimelineProvider(sessions);
    try {
      const session = sessions.startSession({ title: "Patch" });
      const metadata = { source: "codex-hook", confidence: "reported" as const,
        externalTurnId: "turn", externalCallId: "patch" };
      const payload = { tool: "apply_patch", command: "*** Begin Patch\n…", cwd: "/workspace" };
      const request = sessions.recordEvent({ ...metadata, type: "tool-call", timestamp: 2_000,
        payload: { ...payload, phase: "requested", outcome: "unknown" } });
      const root = timeline.getChildren()[0];
      const turn = timeline.getChildren(root)[0];
      const pending = timeline.getChildren(turn)[0];
      assert.ok(pending instanceof AgentEventItem);
      assert.strictEqual(pending.id, request?.id);
      assert.strictEqual(pending.label, `${new Date(2_000).toLocaleTimeString()} · ${payload.command}`);
      assert.match(String(pending.description), /Requested; execution not confirmed/);

      const interleaved = sessions.recordEvent({ ...metadata, externalCallId: "shell", type: "tool-call", timestamp: 2_500,
        payload: { tool: "Bash", command: "git status", cwd: "/workspace", phase: "requested", outcome: "unknown" } });
      const result = sessions.recordEvent({ ...metadata, type: "tool-call", timestamp: 3_000,
        payload: { ...payload, phase: "completed", outcome: "succeeded", exitCode: 0, durationMs: 200 } });
      const file = sessions.recordEvent({ ...metadata, type: "file-modified", timestamp: 3_000,
        payload: { uri: "file:///workspace/source.ts" } });
      const unrelated = sessions.recordEvent({ ...metadata, externalCallId: "different-call", type: "file-created", timestamp: 3_000,
        payload: { uri: "file:///workspace/new.ts" } });
      const items = timeline.getChildren(turn);
      assert.deepStrictEqual(items.map((item) => item.id), [result?.id, file?.id, unrelated?.id, interleaved?.id, request?.id]);
      assert.ok(items.every((item) => item instanceof AgentEventItem && item.collapsibleState === vscode.TreeItemCollapsibleState.None));
      assert.ok(items.every((item) => timeline.getChildren(item).length === 0));
      assert.strictEqual(items[4].id, pending.id);
      const refreshedTurn = timeline.getChildren(root)[0];
      assert.strictEqual(refreshedTurn.description, "2 files · 2 calls · 0 failed");
      const before = sessions.getSession(session.id);
      timeline.setFailuresOnly(true);
      assert.deepStrictEqual(timeline.getChildren(), []);
      timeline.setFailuresOnly(false);
      assert.deepStrictEqual(sessions.getSession(session.id), before);
      assert.deepStrictEqual(timeline.getChildren(turn).map((item) => item.id), items.map((item) => item.id));
    } finally {
      timeline.dispose();
      sessions.dispose();
    }
  });

  test("filters confirmed failures and isolates identical call IDs across turns and sessions", () => {
    const sessions = new SessionManager(new EventStore(), () => 1_000);
    const timeline = new SessionTimelineProvider(sessions);
    try {
      const first = sessions.startSession({ title: "First", externalSessionId: "first" });
      const second = sessions.startSession({ title: "Second", externalSessionId: "second" });
      for (const [sessionId, turn, outcome] of [
        [first.id, "turn-1", "failed"], [first.id, "turn-2", "unknown"], [second.id, "turn-1", "succeeded"],
      ] as const) {
        for (const phase of ["requested", "completed"] as const) {
          sessions.recordEvent({ type: "tool-call", source: "codex-hook", confidence: "reported",
            externalTurnId: turn, externalCallId: "same-id", timestamp: phase === "requested" ? 2_000 : 3_000,
            payload: { tool: "Bash", command: "node -e 'work()'", cwd: "/workspace", phase,
              outcome: phase === "requested" ? "unknown" : outcome } }, sessionId);
        }
      }
      const all = timeline.getChildren().flatMap((root) => timeline.getChildren(root))
        .flatMap((turn) => timeline.getChildren(turn)).filter((item) => item instanceof AgentEventItem && item.event.type === "tool-call");
      assert.strictEqual(all.length, 6);
      assert.strictEqual(new Set(all.map((item) => item.id)).size, 6);
      assert.ok(all.some((item) => String(item.description).includes("Result received; outcome unknown")));
      const before = sessions.getSessions();
      timeline.setFailuresOnly(true);
      const roots = timeline.getChildren();
      assert.deepStrictEqual(roots.map((item) => item.id), [first.id]);
      const turns = timeline.getChildren(roots[0]);
      assert.strictEqual(turns.length, 1);
      assert.ok(turns[0] instanceof AgentTurnItem && turns[0].externalTurnId === "turn-1");
      const failed = timeline.getChildren(turns[0]);
      assert.strictEqual(failed.length, 2);
      assert.ok(failed[0] instanceof AgentEventItem && failed[1] instanceof AgentEventItem);
      assert.match(String(failed[0].description), /^Failed/);
      assert.match(String(failed[1].description), /^Requested/);
      assert.ok(failed.every((item) => item instanceof AgentEventItem && item.event.sessionId === first.id && item.event.externalTurnId === "turn-1"));
      assert.strictEqual(timeline.getChildren(failed[0]).length, 0);
      assert.deepStrictEqual(sessions.getSessions(), before);
      timeline.setFailuresOnly(false);
      assert.strictEqual(timeline.getChildren().length, 2);
    } finally {
      timeline.dispose();
      sessions.dispose();
    }
  });

  test("keeps equal-time events in recorded order and never infers failed calls from equal command text", () => {
    const sessions = new SessionManager(new EventStore(), () => 1_000);
    const timeline = new SessionTimelineProvider(sessions);
    try {
      sessions.startSession({ title: "No call IDs" });
      for (const phase of ["requested", "completed"] as const) {
        sessions.recordEvent({ type: "tool-call", source: "codex-hook", confidence: "reported",
          externalTurnId: "turn", timestamp: 2_000,
          payload: { tool: "Bash", command: "python3 -c 'work()'", cwd: "/workspace", phase, outcome: "unknown" } });
      }
      const root = timeline.getChildren()[0];
      const turn = timeline.getChildren(root)[0];
      const calls = timeline.getChildren(turn);
      assert.strictEqual(calls.length, 2);
      assert.strictEqual(new Set(calls.map((call) => call.id)).size, 2);
      assert.ok(calls.every((call) => String(call.label).endsWith("python3 -c 'work()'")));
      assert.match(String(calls[0].description), /^Requested/);
      assert.match(String(calls[1].description), /^Result received; outcome unknown/);
      timeline.setFailuresOnly(true);
      assert.deepStrictEqual(timeline.getChildren(), []);
      const failure = sessions.recordEvent({ type: "tool-call", source: "codex-hook", confidence: "reported",
        externalTurnId: "turn", timestamp: 3_000,
        payload: { tool: "Bash", command: "python3 -c 'work()'", cwd: "/workspace", phase: "completed", outcome: "failed" } });
      assert.strictEqual(timeline.getChildren().length, 1);
      assert.deepStrictEqual(timeline.getChildren(turn).map((item) => item.id), [failure?.id]);
    } finally {
      timeline.dispose();
      sessions.dispose();
    }
  });

  test("separates conversation turns, shows newest first, and refreshes existing groups", () => {
    const sessions = new SessionManager(new EventStore(), () => 1_000);
    const timeline = new SessionTimelineProvider(sessions);
    let refreshes = 0;
    const subscription = timeline.onDidChangeTreeData(() => refreshes++);
    try {
      const session = sessions.startSession({ title: "Multiple turns" });
      for (const [externalTurnId, timestamp] of [
        ["turn-2", 4_000], ["turn-1", 2_000], ["turn-2", 4_500], ["turn-1", 3_000],
      ] as const) {
        sessions.recordEvent({
          type: "file-modified", source: "codex-hook", confidence: "reported",
          externalTurnId, timestamp, payload: { uri: "file:///workspace/source.ts" },
        });
      }
      const before = sessions.getSession(session.id);
      const root = timeline.getChildren()[0];
      const groups = timeline.getChildren(root);
      assert.ok(groups.every((item) => item instanceof AgentTurnItem));
      const turns = groups as AgentTurnItem[];
      assert.deepStrictEqual(turns.map((item) => item.externalTurnId), ["turn-2", "turn-1", undefined]);
      assert.strictEqual(turns[0].label, `${new Date(4_000).toLocaleTimeString()} · Turn 2`);
      assert.strictEqual(turns[1].label, `${new Date(2_000).toLocaleTimeString()} · Turn 1`);
      assert.strictEqual(turns[0].collapsibleState, vscode.TreeItemCollapsibleState.Expanded);
      assert.strictEqual(turns[1].collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
      assert.strictEqual(turns[2].collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
      const events = timeline.getChildren(turns[0]) as AgentEventItem[];
      assert.deepStrictEqual(events.map((item) => item.event.timestamp), [4_500, 4_000]);
      assert.strictEqual(events[0].label, `${new Date(4_500).toLocaleTimeString()} · file-modified`);
      assert.deepStrictEqual(timeline.getChildren(events[0]), []);
      const allEvents = turns.flatMap((turn) => timeline.getChildren(turn)) as AgentEventItem[];
      assert.deepStrictEqual(allEvents.map((item) => item.id).sort(), before?.events.map((event) => event.id).sort());
      assert.deepStrictEqual(sessions.getSession(session.id), before);

      const refreshed = sessions.recordEvent({
        type: "file-created", source: "codex-hook", confidence: "reported",
        externalTurnId: "turn-2", timestamp: 5_000, payload: { uri: "file:///workspace/new.ts" },
      });
      assert.ok(refreshed);
      assert.strictEqual(timeline.getChildren(turns[0])[0].id, refreshed.id);
      assert.deepStrictEqual(timeline.getChildren(root).map((item) => item.id), turns.map((item) => item.id));
      sessions.recordEvent({
        type: "file-deleted", source: "codex-hook", confidence: "reported",
        externalTurnId: "turn-3", timestamp: 6_000, payload: { uri: "file:///workspace/old.ts" },
      });
      const updated = timeline.getChildren(root) as AgentTurnItem[];
      assert.deepStrictEqual(updated.map((item) => item.externalTurnId), ["turn-3", "turn-2", "turn-1", undefined]);
      assert.strictEqual(updated[0].collapsibleState, vscode.TreeItemCollapsibleState.Expanded);
      assert.strictEqual(updated[1].id, turns[0].id);
      assert.strictEqual(updated[1].description, "2 files · 0 calls · 0 failed");
      assert.strictEqual(refreshes, 7);
    } finally {
      subscription.dispose();
      timeline.dispose();
      sessions.dispose();
    }
  });

  test("orders sessions by latest activity and keeps events without turn IDs separate", () => {
    const sessions = new SessionManager(new EventStore(), () => 10_000);
    const timeline = new SessionTimelineProvider(sessions);
    try {
      const first = sessions.startSession({ title: "First", externalSessionId: "first", startedAt: 1_000 });
      const second = sessions.startSession({ title: "Second", externalSessionId: "second", startedAt: 2_000 });
      for (const [sessionId, timestamp] of [[first.id, 6_000], [second.id, 5_000]] as const) {
        sessions.recordEvent({
          type: "file-modified", source: "codex-hook", confidence: "reported",
          externalTurnId: "shared-turn-id", timestamp, payload: { uri: "file:///workspace/source.ts" },
        }, sessionId);
      }
      const roots = timeline.getChildren();
      assert.deepStrictEqual(roots.map((item) => item.id), [first.id, second.id]);
      const firstTurn = timeline.getChildren(roots[0])[0];
      const secondTurn = timeline.getChildren(roots[1])[0];
      assert.notStrictEqual(firstTurn.id, secondTurn.id);
      assert.strictEqual((timeline.getChildren(firstTurn)[0] as AgentEventItem).event.sessionId, first.id);
      assert.strictEqual((timeline.getChildren(secondTurn)[0] as AgentEventItem).event.sessionId, second.id);

      sessions.recordEvent({
        type: "file-modified", source: "codex-hook", confidence: "reported",
        externalTurnId: "", timestamp: 7_000, payload: { uri: "file:///workspace/legacy.ts" },
      }, second.id);
      sessions.endSession("Done", second.id);
      assert.deepStrictEqual(timeline.getChildren().map((item) => item.id), [second.id, first.id]);
      const groups = timeline.getChildren(roots[1]) as AgentTurnItem[];
      assert.deepStrictEqual(groups.map((item) => item.externalTurnId), ["shared-turn-id", undefined]);
      assert.deepStrictEqual((timeline.getChildren(groups[1]) as AgentEventItem[]).map((item) => item.event.type),
        ["session-end", "file-modified", "session-start"]);
      assert.strictEqual(groups[1].description, "1 file · 0 calls · 0 failed");
      assert.strictEqual(timeline.getChildren(groups[0]).length, 1);
    } finally {
      timeline.dispose();
      sessions.dispose();
    }
  });
});
