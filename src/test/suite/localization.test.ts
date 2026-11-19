import * as assert from "assert";
import * as vscode from "vscode";
import { computeHunks } from "../../diff/computeHunks";
import { DiffService } from "../../diff/DiffService";
import { EventStore } from "../../session/EventStore";
import { MemoryBaselineStore } from "../../session/MemoryBaselineStore";
import { ReviewSession } from "../../session/ReviewSession";
import { SessionManager } from "../../session/SessionManager";
import { AllAgentChangesItem, CurrentTurnItem, FileChangeItem, HunkChangeItem } from "../../ui/ChangeTreeProvider";
import { AgentEventItem, AgentSessionItem, AgentTurnItem } from "../../ui/SessionTimelineProvider";

suite("Review localization", () => {
  let languageDescriptor: PropertyDescriptor;

  setup(() => {
    const descriptor = Object.getOwnPropertyDescriptor(vscode.env, "language");
    assert.ok(descriptor);
    languageDescriptor = descriptor;
  });

  teardown(async () => {
    await vscode.workspace.getConfiguration("agentTrail").update("language", "en", true);
    Object.defineProperty(vscode.env, "language", languageDescriptor);
  });

  for (const [language, setting, chinese] of [
    ["en", undefined, true], ["en", "zh-CN", true], ["zh-cn", "en", false],
  ] as const) {
    test(`renders review and timeline text for host ${language} with setting ${setting} while preserving commands and data`, async () => {
      await vscode.workspace.getConfiguration("agentTrail").update("language", setting, true);
      Object.defineProperty(vscode.env, "language", { value: language, configurable: true });
      assert.strictEqual(new CurrentTurnItem().label, chinese ? "待审查" : "Pending Review");
      const history = new AllAgentChangesItem();
      assert.strictEqual(history.label, chinese ? "历史记录" : "History");
      assert.strictEqual(history.description, chinese ? "仅供参考" : "Reference only");
      const uri = vscode.Uri.file("/workspace/source.ts");
      const hunks = computeHunks(uri.toString(), "before\n", "after\n");
      const file = new FileChangeItem(uri, { uri: uri.toString(), hunks });
      assert.strictEqual(file.description, chinese ? "+1 −1 · 1 处变更" : "+1 −1 · 1 hunk");
      assert.strictEqual(file.command?.command, "cursorForgery.openHunk");
      const hunk = new HunkChangeItem(uri, hunks[0]);
      assert.strictEqual(hunk.command?.title, chinese ? "打开变更" : "Open Change");
      assert.strictEqual(hunk.description, "after");
      assert.strictEqual(hunk.command?.command, "cursorForgery.openHunk");
      const sessions = new SessionManager(new EventStore(), () => 1_000);
      try {
        sessions.startSession({ title: "My custom session" });
        const event = sessions.recordEvent({
          type: "command-end",
          source: "terminal",
          confidence: "observed",
          timestamp: 9_200,
          payload: {
            commandId: "test-command",
            command: "npm test",
            cwd: "/workspace/project",
            startedAt: 1_000,
            endedAt: 9_200,
            duration: 8_200,
            exitCode: 0,
          },
        });
        assert.ok(event);
        const item = new AgentEventItem(event);
        assert.strictEqual(item.label, `${new Date(event.timestamp).toLocaleTimeString()} · npm test`);
        assert.strictEqual(item.description, chinese
          ? "命令结束 · 工作目录: /workspace/project · 耗时: 8.2秒 · 退出码: 0"
          : "command-end · cwd: /workspace/project · duration: 8.2s · exit: 0");
        assert.ok(String(item.tooltip).includes(chinese ? "已观察到终端活动，执行者未知。" : "Observed terminal activity; the actor is unknown."));
        assert.strictEqual(item.event.type, "command-end");
        assert.strictEqual(item.event.source, "terminal");
        const fileEvent = sessions.recordEvent({
          type: "file-modified", source: "filesystem", confidence: "observed",
          payload: { uri: uri.toString() },
        });
        assert.ok(fileEvent);
        const fileItem = new AgentEventItem(fileEvent);
        assert.strictEqual(fileItem.label, `${new Date(fileEvent.timestamp).toLocaleTimeString()} · ${chinese ? "文件修改" : "file-modified"}`);
        assert.ok(String(fileItem.tooltip).includes(chinese ? "来源: 文件系统" : "Source: filesystem"));
        const reason = new AgentEventItem(fileEvent, "unverified-patch");
        assert.ok(String(reason.label).endsWith("source.ts"));
        const expected = chinese ? "文件级审查 · 无法精确还原补丁" : "File-level review · could not reconstruct the patch exactly";
        assert.ok(String(reason.description).startsWith(expected));
        assert.ok(String(reason.tooltip).includes(expected));
        const turn = new AgentTurnItem(event.sessionId, "turn-1", [event], 1, true);
        assert.strictEqual(turn.label, `${new Date(event.timestamp).toLocaleTimeString()} · ${chinese ? "第 1 轮" : "Turn 1"}`);
        assert.strictEqual(turn.description, chinese ? "0 个文件 · 0 次调用 · 0 次失败" : "0 files · 0 calls · 0 failed");
        const unassigned = new AgentTurnItem(event.sessionId, undefined, [event], 0, false);
        assert.strictEqual(unassigned.label, `${new Date(event.timestamp).toLocaleTimeString()} · ${chinese ? "未分轮记录" : "Unassigned events"}`);
        const active = sessions.getCurrentSession();
        assert.ok(active);
        const activeItem = new AgentSessionItem(active);
        assert.strictEqual(activeItem.label, "My custom session");
        assert.strictEqual(activeItem.description, chinese ? "进行中 · 1 个文件 · 0 次调用 · 0 次失败" : "active · 1 file · 0 calls · 0 failed");
        assert.ok(String(activeItem.tooltip).startsWith(chinese ? "未知 / 未知" : "unknown / unknown"));
        const ended = sessions.endSession();
        assert.ok(ended);
        assert.strictEqual(new AgentSessionItem(ended).description, chinese ? "已结束 · 1 个文件 · 0 次调用 · 0 次失败" : "ended · 1 file · 0 calls · 0 failed");
      } finally {
        sessions.dispose();
      }
    });
  }

  test("does not create a Codex timeline when a review starts", async () => {
    Object.defineProperty(vscode.env, "language", { value: "zh-cn", configurable: true });
    const store = new MemoryBaselineStore();
    const session = new ReviewSession(store, new DiffService(store));
    try {
      await session.start();
      assert.deepStrictEqual(session.agentSessions.getSessions(), []);
    } finally {
      session.dispose();
    }
  });
});
