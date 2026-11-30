import * as vscode from "vscode";
import { promises as fs } from "fs";
import { localize } from "./localize";
import { CodeBookmarkStore } from "./bookmarks/CodeBookmarkStore";
import { registerCodeBookmarkCommands } from "./commands/CodeBookmarkCommands";
import { HunkCommands } from "./commands/HunkCommands";
import { TurnReview } from "./commands/TurnReview";
import { ObservedFileCommands } from "./commands/ObservedFileCommands";
import { ChangeReviewView } from "./ui/ChangeReviewView";
import { FileCommands } from "./commands/FileCommands";
import { DiffService } from "./diff/DiffService";
import { WorkspaceBaselineStore } from "./session/WorkspaceBaselineStore";
import { ReviewSession } from "./session/ReviewSession";
import { CodexEventReader } from "./codex/CodexEventReader";
import { installCodexHooks } from "./codex/CodexHookSetup";
import {
  BASELINE_SCHEME,
  BaselineContentProvider,
} from "./ui/BaselineContentProvider";
import { HunkCodeLensProvider } from "./ui/HunkCodeLensProvider";
import { SelectionHoverProvider } from "./ui/SelectionHoverProvider";
import { ChangeTreeProvider, ObservedFileItem } from "./ui/ChangeTreeProvider";
import { ChangeStatusBar } from "./ui/ChangeStatusBar";
import { SessionTimelineProvider } from "./ui/SessionTimelineProvider";
import { CodeBookmarksProvider } from "./ui/CodeBookmarksProvider";

export function activate(context: vscode.ExtensionContext): void {
  const baselineStore = new WorkspaceBaselineStore();
  const diffs = new DiffService(baselineStore);
  const session = new ReviewSession(baselineStore, diffs);
  const baselineProvider = new BaselineContentProvider(baselineStore);
  const hunkCommands = new HunkCommands(
    baselineStore,
    diffs,
    session,
    baselineProvider,
  );
  const observedFiles = new ObservedFileCommands(diffs, baselineStore, baselineProvider);
  const turnReview = new TurnReview(session, hunkCommands);
  const codeLensProvider = new HunkCodeLensProvider(diffs);
  const selectionHoverProvider = new SelectionHoverProvider();
  const treeProvider = new ChangeTreeProvider(diffs);
  const statusBar = new ChangeStatusBar(diffs, session);
  const timelineProvider = new SessionTimelineProvider(session.agentSessions);
  const timelineView = vscode.window.createTreeView("cursorForgery.timeline", {
    treeDataProvider: timelineProvider,
    showCollapseAll: true,
  });
  const bookmarkStore = new CodeBookmarkStore(context.workspaceState);
  const bookmarkProvider = new CodeBookmarksProvider(bookmarkStore);
  const bookmarkView = vscode.window.createTreeView("cursorForgery.codeBookmarks", { treeDataProvider: bookmarkProvider });
  let codexConnectionError = false;
  const readerErrors = new Set<string>();
  const reportCodexError = (error: unknown, root?: string): void => {
    if (root) { readerErrors.add(root); }
    else { codexConnectionError = true; }
    updateTimelineUi();
    const message = error instanceof Error ? error.message : String(error);
    void vscode.window.showErrorMessage(localize(`AgentTrail Codex connection: ${message}`, `AgentTrail Codex 接入：${message}`));
  };
  const readers = new Map<string, CodexEventReader>();
  const storagePath = !vscode.env.remoteName &&
    ["file", "vscode-userdata"].includes(context.globalStorageUri.scheme)
    ? context.globalStorageUri.fsPath : undefined;
  let disposed = false;
  let pendingReaders: Promise<void> = Promise.resolve();
  const updateTimelineUi = (): void => {
    if (disposed) { return; }
    const { recording, lastEventAt } = session.codexEvents.getRecordingStatus();
    const failuresOnly = timelineProvider.isShowingFailuresOnly();
    timelineView.description = failuresOnly ? localize("Failed calls only", "仅失败调用") : undefined;
    if (!vscode.workspace.workspaceFolders?.length) {
      timelineView.message = localize("Open a workspace folder to record Codex activity.", "打开工作区文件夹以记录 Codex 活动。");
    } else if (!vscode.workspace.isTrusted) {
      timelineView.message = localize("Trust this workspace to record Codex activity.", "信任当前工作区后可记录 Codex 活动。");
    } else if (!storagePath || !vscode.workspace.workspaceFolders.some((folder) => folder.uri.scheme === "file")) {
      timelineView.message = localize("Codex hooks require a local desktop workspace.", "Codex hooks 需要本地桌面工作区。");
    } else if (codexConnectionError || readerErrors.size > 0) {
      timelineView.message = localize("Codex connection error. Use Connect Codex to retry.", "Codex 接入异常，可通过“接入 Codex”重试。");
    } else if (session.getState() === "capturing") {
      timelineView.message = localize("Capturing the review baseline…", "正在捕获审查基线…");
    } else if (!recording) {
      timelineView.message = localize("Recording paused. Start a session to resume.", "已暂停记录，开始会话可恢复。");
    } else if (lastEventAt === undefined) {
      timelineView.message = localize("Waiting for the first event. Connect Codex and trust its hooks to begin.", "等待首条事件。请接入 Codex 并信任 hooks。");
    } else {
      const time = new Date(lastEventAt).toLocaleTimeString();
      timelineView.message = localize(`Latest Codex event: ${time}`, `最近 Codex 事件：${time}`);
    }
    if (failuresOnly && timelineProvider.getChildren().length === 0) {
      timelineView.message += localize(" No failed calls.", " 暂无失败调用。");
    }
  };
  const startCodexReaders = async (): Promise<void> => {
    if (!vscode.workspace.isTrusted || !storagePath) { return; }
    pendingReaders = pendingReaders.catch(() => {}).then(async () => {
      const folders = session.codexEvents.getRecordingStatus().recording ? (vscode.workspace.workspaceFolders ?? []) : [];
      const roots = new Set(await Promise.all(folders
        .filter((folder) => folder.uri.scheme === "file")
        .map((folder) => fs.realpath(folder.uri.fsPath))));
      if (disposed) { return; }
      for (const [root, reader] of readers) {
        if (!roots.has(root)) {
          reader.dispose();
          readers.delete(root);
          readerErrors.delete(root);
        }
      }
      for (const root of roots) {
        if (disposed || readers.has(root)) { continue; }
        const reader = new CodexEventReader(storagePath, root,
          (event) => {
            session.codexEvents.accept(event);
            readerErrors.delete(root);
            updateTimelineUi();
          }, (error) => reportCodexError(error, root));
        readers.set(root, reader);
        try {
          await reader.start();
        } catch (error) {
          reader.dispose();
          readers.delete(root);
          throw error;
        }
      }
    });
    await pendingReaders;
    updateTimelineUi();
  };
  const connectCodex = async (): Promise<void> => {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showInformationMessage(localize("Trust this workspace before connecting Codex.", "请先信任当前工作区，再接入 Codex。"));
      return;
    }
    const folders = vscode.workspace.workspaceFolders?.filter((folder) => folder.uri.scheme === "file") ?? [];
    if (!folders.length || !storagePath) {
      void vscode.window.showInformationMessage(localize("Codex hooks currently require a local VS Code workspace.", "Codex hooks 目前需要本地 VS Code 工作区。"));
      return;
    }
    try {
      const config = await installCodexHooks(storagePath,
        vscode.Uri.joinPath(context.extensionUri, "out", "codex", "hook.js").fsPath, process.execPath);
      await startCodexReaders();
      codexConnectionError = false;
      updateTimelineUi();
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(config));
      void vscode.window.showInformationMessage(localize(
        "Shared user-level Codex hooks configured. Review and trust them in Codex (CLI: /hooks), then start a new turn. New local projects connect automatically. Reconnect after an AgentTrail update to refresh the script.",
        "已配置共用的用户级 Codex hooks。请在 Codex 中审查并信任（CLI：/hooks），然后开始新一轮任务。新打开的本地项目会自动接入。更新 AgentTrail 后可再次接入以更新脚本。",
      ));
    } catch (error) { reportCodexError(error); }
  };
  const updateAgentSessionUi = (): void => {
    void vscode.commands.executeCommand(
      "setContext", "cursorForgery.agentSessionActive",
      session.agentSessions.getCurrentSession() !== undefined,
    );
    updateTimelineUi();
  };
  const agentSessionSubscription = session.agentSessions.onDidChange(updateAgentSessionUi);
  updateAgentSessionUi();
  const fileCommands = new FileCommands(
    baselineStore,
    diffs,
    session,
    baselineProvider,
  );
  const baselineChangeSubscription = session.onDidAdvanceBaseline((uri) =>
    baselineProvider.refresh(uri),
  );
  const reviewView = new ChangeReviewView(context.extensionUri, treeProvider, session, turnReview);
  const reviewViewRegistration = vscode.window.registerWebviewViewProvider("cursorForgery.changes", reviewView);
  let previousState: string | undefined;
  let previousHasPending: boolean | undefined;
  let previousHasListed: boolean | undefined;
  let previousActiveFileHasPending: boolean | undefined;
  const updateReviewUi = (): void => {
    const state = session.getState();
    const hasPending = state === "ready" && diffs.getFileCount() > 0;
    if (state !== previousState) {
      previousState = state;
      void vscode.commands.executeCommand(
        "setContext", "cursorForgery.sessionState", state,
      );
    }
    const hasListed = state === "ready" && diffs.getListedFileCount() > 0;
    if (hasListed !== previousHasListed) {
      previousHasListed = hasListed;
      void vscode.commands.executeCommand("setContext", "cursorForgery.hasListedChanges", hasListed);
    }
    if (hasPending !== previousHasPending) {
      previousHasPending = hasPending;
      void vscode.commands.executeCommand(
        "setContext", "cursorForgery.hasPendingChanges", hasPending,
      );
    }
    const activeUri = vscode.window.activeTextEditor?.document.uri;
    const activeFileHasPending =
      hasPending && activeUri !== undefined && diffs.get(activeUri) !== undefined;
    if (activeFileHasPending !== previousActiveFileHasPending) {
      previousActiveFileHasPending = activeFileHasPending;
      void vscode.commands.executeCommand(
        "setContext", "cursorForgery.activeFileHasPendingChanges", activeFileHasPending,
      );
    }
    updateTimelineUi();
  };
  const stateSubscription = session.onDidChangeState((state) => {
    if (state !== "ready") { turnReview.stop(); }
    void startCodexReaders().catch(reportCodexError);
    updateReviewUi();
  });
  const pendingSubscription = diffs.onDidChange(updateReviewUi);
  const activeEditorSubscription = vscode.window.onDidChangeActiveTextEditor(
    updateReviewUi,
  );
  const refreshLanguage = (): void => {
    reviewView.refresh();
    timelineView.title = localize("Session Timeline", "会话时间线");
    bookmarkView.title = localize("Code Bookmarks", "代码书签");
    bookmarkProvider.refresh();
    treeProvider.refresh();
    timelineProvider.refresh();
    codeLensProvider.refresh();
    statusBar.update();
    turnReview.refresh();
    updateReviewUi();
  };
  refreshLanguage();
  let sessionStartInProgress = false;
  const startSession = async (isReset = false, automatic = false): Promise<void> => {
    if (sessionStartInProgress) {
      void vscode.window.showInformationMessage(
        localize("AgentTrail is already capturing a baseline.", "正在捕获审查基线，请稍候。"),
      );
      return;
    }

    sessionStartInProgress = true;
    try {
      const result = automatic
        ? await session.start()
        : await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: isReset ? localize("Resetting AgentTrail session", "正在重置审查会话") : localize("Starting AgentTrail session", "正在开始审查会话"),
              cancellable: false,
            },
            (_progress, _token) =>
              session.start((message) => _progress.report({ message })),
          );
      await startCodexReaders();
      if (!automatic) {
        void vscode.window.showInformationMessage(
          localize(`AgentTrail session ${isReset ? "reset" : "started"} with ${result.fileCount} files using a ${result.kind} baseline.`, `审查会话已${isReset ? "重置" : "开始"}，包含 ${result.fileCount} 个文件，使用${result.kind === "git" ? " Git " : "内存"}基线。`),
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(message);
    } finally {
      sessionStartInProgress = false;
    }
  };
  const addToCodexThread = async (uri?: vscode.Uri): Promise<void> => {
    if (!uri) {
      return;
    }
    if (!vscode.extensions.getExtension("openai.chatgpt")) {
      void vscode.window.showInformationMessage(
        localize("Install and enable the Codex extension to add this resource.", "请安装并启用 Codex 扩展以添加此资源。"),
      );
      return;
    }

    await vscode.commands.executeCommand("chatgpt.addFileToThread", uri);
  };

  context.subscriptions.push(
    { dispose: () => { disposed = true; readers.forEach((reader) => reader.dispose()); readers.clear(); } },
    vscode.workspace.onDidGrantWorkspaceTrust(() => { void startCodexReaders().catch(reportCodexError); }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      bookmarkProvider.refresh();
      updateTimelineUi();
      void startCodexReaders().then(async () => {
        if (!disposed && vscode.workspace.workspaceFolders?.length) { await startSession(false, true); }
      }).catch(reportCodexError);
    }),
    vscode.commands.registerCommand("cursorForgery.connectCodex", connectCodex),
    vscode.commands.registerCommand("cursorForgery.toggleTimelineFailures", async () => {
      const enabled = !timelineProvider.isShowingFailuresOnly();
      timelineProvider.setFailuresOnly(enabled);
      await vscode.commands.executeCommand("setContext", "cursorForgery.timelineFailuresOnly", enabled);
      updateTimelineUi();
    }),
    turnReview,
    vscode.commands.registerCommand("cursorForgery.switchLanguage", async () => {
      const language = await vscode.window.showQuickPick([
        { label: "简体中文", value: "zh-CN" },
        { label: "English", value: "en" },
      ], { title: "AgentTrail · 选择语言 / Select language" });
      if (language) {
        await vscode.workspace.getConfiguration("agentTrail").update("language", language.value, vscode.ConfigurationTarget.Global);
      }
    }),
    vscode.commands.registerCommand("cursorForgery.reviewTurn", (item) => turnReview.start(item)),
    vscode.commands.registerCommand("cursorForgery.turnReviewActions", () => turnReview.actions()),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("agentTrail.language")) { refreshLanguage(); }
    }),
    session,
    baselineProvider,
    codeLensProvider,
    selectionHoverProvider,
    treeProvider,
    statusBar,
    timelineProvider,
    timelineView,
    bookmarkProvider,
    bookmarkView,
    registerCodeBookmarkCommands(bookmarkStore, () => bookmarkProvider.refresh()),
    agentSessionSubscription,
    baselineChangeSubscription,
    stateSubscription,
    pendingSubscription,
    activeEditorSubscription,
    reviewView,
    reviewViewRegistration,
    vscode.commands.registerCommand("cursorForgery.collapseChanges", () => reviewView.collapseAll()),
    vscode.workspace.registerTextDocumentContentProvider(
      BASELINE_SCHEME,
      baselineProvider,
    ),
    vscode.languages.registerCodeLensProvider(
      { scheme: "file" },
      codeLensProvider,
    ),
    vscode.languages.registerHoverProvider(
      { scheme: "file" },
      selectionHoverProvider,
    ),
    vscode.commands.registerCommand("cursorForgery.endAgentSession", async () => {
      await session.endAgentSession();
      await startCodexReaders();
      updateTimelineUi();
    }),
    vscode.commands.registerCommand("cursorForgery.startSession", () => startSession()),
    vscode.commands.registerCommand("cursorForgery.resetSession", () =>
      startSession(true),
    ),
    vscode.commands.registerCommand(
      "cursorForgery.acceptHunk",
      (target, hunkId) => turnReview.decide((allowed) => hunkCommands.acceptHunk(target, hunkId, allowed)),
    ),
    vscode.commands.registerCommand(
      "cursorForgery.rejectHunk",
      (target, hunkId) => turnReview.decide((allowed) => hunkCommands.rejectHunk(target, hunkId, allowed)),
    ),
    vscode.commands.registerCommand(
      "cursorForgery.requestHunkChange",
      (target, hunkId) => hunkCommands.requestHunkChange(target, hunkId),
    ),
    vscode.commands.registerCommand(
      "cursorForgery.openHunkDiff",
      (target, hunkId) => hunkCommands.openHunkDiff(target, hunkId),
    ),
    vscode.commands.registerCommand(
      "cursorForgery.openHunk",
      (target, hunkId, historical) =>
        hunkCommands.openHunk(target, hunkId, historical),
    ),
    vscode.commands.registerCommand("cursorForgery.openObservedFile", (uri: string, eventId: string) =>
      observedFiles.open(uri, eventId, false)),
    vscode.commands.registerCommand("cursorForgery.inspectObservedFile", (uri: string, eventId: string) =>
      observedFiles.open(uri, eventId, true)),
    vscode.commands.registerCommand("cursorForgery.markObservedReviewed", (item: ObservedFileItem) => {
      if (item instanceof ObservedFileItem) { return turnReview.markFile(item.uri.toString(), item.event.id); }
    }),
    vscode.commands.registerCommand("cursorForgery.acceptFile", (target, eventId?: string) =>
      turnReview.fileDecision(() => fileCommands.acceptFile(target, eventId)),
    ),
    vscode.commands.registerCommand("cursorForgery.rejectFile", (target) =>
      turnReview.fileDecision(() => fileCommands.rejectFile(target)),
    ),
    vscode.commands.registerCommand("cursorForgery.acceptAll", () =>
      turnReview.fileDecision(() => fileCommands.acceptAll()),
    ),
    vscode.commands.registerCommand("cursorForgery.rejectAll", () =>
      turnReview.fileDecision(() => fileCommands.rejectAll()),
    ),
    vscode.commands.registerCommand(
      "cursorForgery.addToCodexThread",
      addToCodexThread,
    ),
  );

  // VS Code resolves manifest command titles before activating the extension.
  // Both language entries forward to the same public command and preserve its arguments.
  const manifestCommands: { command: string }[] = context.extension.packageJSON.contributes.commands;
  for (const { command } of manifestCommands.filter((entry) => entry.command.endsWith(".en"))) {
    context.subscriptions.push(vscode.commands.registerCommand(command, (...args) =>
      vscode.commands.executeCommand(command.slice(0, -3), ...args)));
  }

  if (vscode.workspace.workspaceFolders?.length) {
    void startCodexReaders().catch(reportCodexError);
    void startSession(false, true);
  }
}

export function deactivate(): void {}
