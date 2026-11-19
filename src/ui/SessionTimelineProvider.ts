import * as path from "path";
import * as vscode from "vscode";
import { localize } from "../localize";
import type { AgentEvent, AgentSession, FileReviewStatus } from "../session/AgentSession";
import type { SessionManager } from "../session/SessionManager";

const eventLabels: Record<AgentEvent["type"], string> = {
  "tool-call": "工具调用",
  "session-start": "会话开始",
  "session-end": "会话结束",
  "file-created": "文件新增",
  "file-modified": "文件修改",
  "file-deleted": "文件删除",
  "command-start": "命令开始",
  "command-end": "命令结束",
};

const reviewLabels: Record<FileReviewStatus, readonly [string, string]> = {
  "observed-write": ["Observed during Codex activity · writer unverified", "Codex 执行期间发生写入 · 来源待确认"],
  checking: ["Checking current contents", "正在核对当前文件"],
  pending: ["Pending review", "可审查"],
  reviewed: ["Reviewed", "已审查"],
  added: ["File-level review · added file", "文件级审查 · 新增文件"],
  deleted: ["File-level review · deleted file", "文件级审查 · 删除文件"],
  rename: ["File-level review · renamed file", "文件级审查 · 文件重命名"],
  crlf: ["File-level review · CRLF patches are unsupported", "文件级审查 · 暂不支持 CRLF 补丁"],
  "missing-before": ["File-level review · no pre-edit text snapshot", "文件级审查 · 缺少修改前的文本快照"],
  "missing-snapshot": ["File-level review · no post-edit text snapshot", "文件级审查 · 缺少修改后的文本快照"],
  "unverified-patch": ["File-level review · could not reconstruct the patch exactly", "文件级审查 · 无法精确还原补丁"],
  "snapshot-mismatch": ["File-level review · file differs from patch result", "文件级审查 · 文件内容与补丁结果不一致"],
  "no-baseline": ["File-level review · file has no review baseline", "文件级审查 · 文件没有审查基线"],
  "no-change": ["No pending difference from this patch", "此补丁未留下待审差异"],
  unsaved: ["File-level review · document has unsaved edits", "文件级审查 · 文件有未保存的编辑"],
  unavailable: ["Cannot verify the current file contents", "无法核对当前文件内容"],
  "content-changed": ["Invalidated · file contents changed", "已失效 · 文件内容已变化"],
  "editor-baseline": ["Invalidated · an editor change advanced the baseline", "已失效 · 编辑后的内容已成为新基线"],
  superseded: ["Superseded by a later file change", "已被后续文件变更取代"],
  reset: ["Previous review baseline has ended", "原审查基线已结束"],
};

const confidenceLabels: Record<AgentEvent["confidence"], string> = {
  observed: "已观察",
  reported: "已上报",
  inferred: "推断",
};

function sourceLabel(source: string): string {
  switch (source) {
    case "filesystem": return localize(source, "文件系统");
    case "terminal": return localize(source, "终端");
    case "extension": return localize(source, "扩展");
    case "codex-hook": return "Codex hook";
    case "unknown": return localize(source, "未知");
    default: return source;
  }
}

export class AgentSessionItem extends vscode.TreeItem {
  constructor(readonly session: AgentSession) {
    super(session.title, session.status === "active"
      ? vscode.TreeItemCollapsibleState.Expanded
      : vscode.TreeItemCollapsibleState.Collapsed);
    this.id = session.id;
    const status = session.status === "active" ? localize("active", "进行中") : localize("ended", "已结束");
    this.description = `${status} · ${activitySummary(session.events)}`;
    const agent = session.agent === "unknown" ? localize("unknown", "未知") : session.agent;
    const provider = session.provider === "unknown" ? localize("unknown", "未知") : session.provider;
    this.tooltip = `${agent} / ${provider}\n${new Date(session.startedAt).toISOString()}${session.externalSessionId ? `\n${localize("Codex session", "Codex 会话")}: ${session.externalSessionId}` : ""}${session.summary ? `\n${session.summary}` : ""}`;
  }
}

export class AgentTurnItem extends vscode.TreeItem {
  constructor(
    readonly sessionId: string,
    readonly externalTurnId: string | undefined,
    events: readonly AgentEvent[],
    readonly turnNumber: number,
    expanded: boolean,
  ) {
    const title = externalTurnId
      ? localize(`Turn ${turnNumber}`, `第 ${turnNumber} 轮`)
      : localize("Unassigned events", "未分轮记录");
    super(`${new Date(events[0].timestamp).toLocaleTimeString()} · ${title}`, expanded
      ? vscode.TreeItemCollapsibleState.Expanded
      : vscode.TreeItemCollapsibleState.Collapsed);
    this.id = JSON.stringify([sessionId, "turn", externalTurnId ?? null]);
    if (externalTurnId) { this.contextValue = "cursorForgery.turn"; }
    this.description = activitySummary(events);
    this.tooltip = [
      title,
      `${new Date(events[0].timestamp).toISOString()} – ${new Date(events[events.length - 1].timestamp).toISOString()}`,
      externalTurnId ? `${localize("Codex turn", "Codex 轮次")}: ${externalTurnId}`
        : localize("These events have no conversation turn ID.", "这些记录没有对话轮次 ID。"),
    ].join("\n");
  }
}

export class AgentEventItem extends vscode.TreeItem {
  constructor(readonly event: AgentEvent, review = "review" in event.payload ? event.payload.review : undefined) {
    const time = new Date(event.timestamp).toLocaleTimeString();
    super(`${time} · ${localize(event.type, eventLabels[event.type])}`, vscode.TreeItemCollapsibleState.None);
    this.id = event.id;
    const source = sourceLabel(event.source);
    const confidence = localize(event.confidence, confidenceLabels[event.confidence]);
    const provenance = `${localize("Source", "来源")}: ${source}\n${localize("Confidence", "可信来源")}: ${confidence}`;
    if (event.type === "tool-call") {
      const payload = event.payload;
      const status = payload.phase === "requested"
        ? localize("Requested; execution not confirmed", "已请求，尚未确认执行")
        : payload.outcome === "succeeded" ? localize("Succeeded", "成功")
          : payload.outcome === "failed" ? localize("Failed", "失败")
            : localize("Result received; outcome unknown", "已返回结果，执行状态未知");
      this.label = `${time} · ${payload.command || payload.tool}`;
      const details = [status, `${localize("cwd", "工作目录")}: ${payload.cwd}`];
      if (payload.phase === "completed") {
        details.push(`${localize("exit", "退出码")}: ${payload.exitCode ?? localize("unknown", "未知")}`);
        details.push(`${localize("duration", "耗时")}: ${payload.durationMs === undefined
          ? localize("unknown", "未知") : `${(payload.durationMs / 1000).toFixed(1)}${localize("s", "秒")}`}`);
      }
      this.description = details.join(" · ");
      this.tooltip = [payload.command || payload.tool, ...details, provenance,
        `${localize("Time", "时间")}: ${new Date(event.timestamp).toISOString()}`,
        `${localize("Codex turn", "Codex 轮次")}: ${event.externalTurnId ?? ""}`, `${localize("Codex tool call", "Codex 工具调用")}: ${event.externalCallId ?? ""}`,
      ].join("\n");
      return;
    }
    if (event.type === "command-start" || event.type === "command-end") {
      const payload = event.payload;
      const cwd = `${localize("cwd", "工作目录")}: ${payload.cwd ?? localize("unknown", "未知")}`;
      const result = event.type === "command-end"
        ? `${localize("duration", "耗时")}: ${(event.payload.duration / 1000).toFixed(1)}${localize("s", "秒")} · ${localize("exit", "退出码")}: ${event.payload.exitCode ?? localize("unknown", "未知")}`
        : localize("start observed", "已观察到开始执行");
      this.label = `${time} · ${payload.command || localize("(command unavailable)", "（无法获取命令）")}`;
      this.description = `${localize(event.type, eventLabels[event.type])} · ${cwd} · ${result}`;
      this.tooltip = [
        payload.command || localize("(command unavailable)", "（无法获取命令）"),
        ...(event.source === "terminal" ? [localize("Observed terminal activity; the actor is unknown.", "已观察到终端活动，执行者未知。")] : []),
        provenance,
        cwd,
        `${localize("startedAt", "开始时间")}: ${new Date(payload.startedAt).toISOString()}`,
        ...(event.type === "command-end" ? [
          `${localize("endedAt", "结束时间")}: ${new Date(event.payload.endedAt).toISOString()}`,
          `${localize("duration", "耗时")}: ${(event.payload.duration / 1000).toFixed(1)}${localize("s", "秒")}`,
          `${localize("exit", "退出码")}: ${event.payload.exitCode ?? localize("unknown", "未知")}`,
        ] : [localize("Command start observed.", "已观察到命令开始执行。")]),
      ].join("\n");
      return;
    }
    const detail = "uri" in event.payload
      ? vscode.workspace.asRelativePath(vscode.Uri.parse(event.payload.uri))
      : "";
    this.description = `${detail ? `${detail} · ` : ""}${source} / ${confidence}`;
    const payloadDetail = event.type === "session-start"
      ? `${localize("Title", "标题")}: ${event.payload.title}`
      : event.type === "session-end"
        ? `${localize("Summary", "摘要")}: ${event.payload.summary}`
        : `${localize("File", "文件")}: ${event.payload.uri}`;
    this.tooltip = `${new Date(event.timestamp).toISOString()}\n${provenance}\n${payloadDetail}`;
    if (review && "uri" in event.payload) {
      const reason = localize(...reviewLabels[review]);
      this.label += " · " + path.basename(vscode.Uri.parse(event.payload.uri).fsPath);
      this.description = `${reason} · ${detail}`;
      this.tooltip += `\n${localize("Review status", "审查状态")}: ${reason}`;
    }
    if (event.source === "filesystem") {
      this.tooltip += `\n${localize("A filesystem change was observed; the actor is unknown.", "已观察到文件系统变化，执行者未知。")}`;
    }
  }
}

type ToolEvent = Extract<AgentEvent, { type: "tool-call" }>;

function callKey(event: AgentEvent): string | undefined {
  return event.externalCallId
    ? JSON.stringify([event.sessionId, event.externalTurnId || null, event.source, event.externalCallId])
    : undefined;
}

function groupCalls(events: readonly AgentEvent[]): ToolEvent[][] {
  const calls = new Map<string, ToolEvent[]>();
  for (const event of events) {
    if (event.type !== "tool-call") { continue; }
    const id = callKey(event) ?? JSON.stringify(["tool-call", event.id]);
    const call = calls.get(id) ?? [];
    call.push(event);
    calls.set(id, call);
  }
  return [...calls.values()];
}

function failedCall(call: readonly ToolEvent[]): boolean {
  const result = [...call].reverse().find((event) => event.payload.phase === "completed");
  return result?.payload.outcome === "failed";
}

function activitySummary(events: readonly AgentEvent[]): string {
  const calls = groupCalls(events);
  const files = new Set(events.filter((event) =>
    event.type === "file-created" || event.type === "file-modified" || event.type === "file-deleted",
  ).map((event) => "uri" in event.payload ? event.payload.uri : ""));
  const failures = calls.filter(failedCall).length;
  return localize(
    `${files.size} file${files.size === 1 ? "" : "s"} · ${calls.length} call${calls.length === 1 ? "" : "s"} · ${failures} failed`,
    `${files.size} 个文件 · ${calls.length} 次调用 · ${failures} 次失败`,
  );
}

type TimelineItem = AgentSessionItem | AgentTurnItem | AgentEventItem;

export class SessionTimelineProvider
  implements vscode.TreeDataProvider<TimelineItem>, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  private readonly subscription: vscode.Disposable;
  private failuresOnly = false;
  readonly onDidChangeTreeData = this.changeEmitter.event;

  constructor(private readonly sessions: SessionManager) {
    this.subscription = sessions.onDidChange(() => this.changeEmitter.fire());
  }

  getTreeItem(element: TimelineItem): vscode.TreeItem {
    return element;
  }

  isShowingFailuresOnly(): boolean {
    return this.failuresOnly;
  }

  setFailuresOnly(enabled: boolean): void {
    this.failuresOnly = enabled;
    this.changeEmitter.fire();
  }

  getChildren(element?: TimelineItem): TimelineItem[] {
    if (!element) {
      return [...this.sessions.getSessions()].filter((session) =>
        !this.failuresOnly || groupCalls(session.events).some(failedCall),
      ).reverse().sort((a, b) =>
        (b.events[b.events.length - 1]?.timestamp ?? b.startedAt) -
        (a.events[a.events.length - 1]?.timestamp ?? a.startedAt),
      ).map((session) => new AgentSessionItem(session));
    }
    if (element instanceof AgentSessionItem) {
      const turns = new Map<string, AgentEvent[]>();
      const unassigned: AgentEvent[] = [];
      for (const event of this.sessions.getSession(element.session.id)?.events ?? []) {
        if (!event.externalTurnId) {
          unassigned.push(event);
          continue;
        }
        const events = turns.get(event.externalTurnId) ?? [];
        events.push(event);
        turns.set(event.externalTurnId, events);
      }
      const items = [...turns].map(([turnId, events], index) => new AgentTurnItem(
        element.session.id, turnId, events, index + 1, index === turns.size - 1,
      )).reverse();
      if (unassigned.length > 0) {
        items.push(new AgentTurnItem(element.session.id, undefined, unassigned, 0, turns.size === 0));
      }
      return this.failuresOnly ? items.filter((item) => this.getChildren(item).length > 0) : items;
    }
    if (element instanceof AgentTurnItem) {
      const events = (this.sessions.getSession(element.sessionId)?.events ?? [])
        .filter((event) => (event.externalTurnId || undefined) === element.externalTurnId);
      const failedEventIds = this.failuresOnly
        ? new Set(groupCalls(events).filter(failedCall).flat().map((event) => event.id))
        : undefined;
      return events.filter((event) => !failedEventIds || failedEventIds.has(event.id))
        .sort((a, b) => b.timestamp - a.timestamp)
        .map((event) => new AgentEventItem(event, this.sessions.getFileReview(event)));
    }
    return [];
  }

  refresh(): void { this.changeEmitter.fire(); }

  dispose(): void {
    this.subscription.dispose();
    this.changeEmitter.dispose();
  }
}
