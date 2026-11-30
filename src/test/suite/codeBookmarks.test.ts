import * as assert from "assert";
import { execFileSync } from "child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { bookmarkFolderKey, CodeBookmarkStore } from "../../bookmarks/CodeBookmarkStore";
import { CodeBookmarksProvider } from "../../ui/CodeBookmarksProvider";

suite("Code bookmarks", () => {
  test("keeps same-named workspace roots distinct after moving a saved workspace", () => {
    const keys = (location: string) => {
      const workspaceFile = vscode.Uri.file(path.join(location, "project.code-workspace"));
      return ["first", "second"].map(parent =>
        bookmarkFolderKey(vscode.Uri.file(path.join(location, parent, "src")), workspaceFile));
    };
    const original = keys("/original");
    assert.notStrictEqual(original[0], original[1]);
    assert.deepStrictEqual(keys("/moved"), original);
  });

  test("asks for a group from the view title and uses the clicked group from its menu", async () => {
    const folder = vscode.workspace.workspaceFolders![0];
    const directory = mkdtempSync(path.join(folder.uri.fsPath, "bookmark-groups-"));
    const relativePath = `${path.basename(directory)}/entry.ts`;
    const file = vscode.Uri.joinPath(folder.uri, relativePath);
    const groupName = "Bookmark command fixture";
    const { showInputBox, showQuickPick, showOpenDialog } = vscode.window;
    const addGroup = CodeBookmarkStore.prototype.addGroup;
    let store: CodeBookmarkStore | undefined;
    let groupChoices = 0;
    let destination: string | undefined;
    try {
      writeFileSync(file.fsPath, "");
      await vscode.window.showTextDocument(file);
      CodeBookmarkStore.prototype.addGroup = function (name) {
        store = this;
        return addGroup.call(this, name);
      };
      Object.assign(vscode.window, {
        showInputBox: async () => groupName,
        showOpenDialog: async () => assert.fail("The active workspace file should be used"),
        showQuickPick: async (items: { id?: string }[]) => {
          groupChoices++;
          return items.find(item => item.id === destination);
        },
      });
      await vscode.commands.executeCommand("cursorForgery.addBookmarkGroup");
      const group = store?.groups.find(item => item.name === groupName);
      assert.ok(store && group);

      vscode.window.showInputBox = async () => "Grouped entry";
      await vscode.commands.executeCommand("cursorForgery.addCodeBookmark", group);
      assert.strictEqual(groupChoices, 1);
      const rootFile = store.bookmarks.find(item => item.relativePath === relativePath && !item.groupId);
      assert.ok(rootFile);
      await vscode.commands.executeCommand("cursorForgery.addCodeBookmarkToGroup", group);
      assert.strictEqual(groupChoices, 1);
      const groupFile = store.bookmarks.find(item => item.relativePath === relativePath && item.groupId === group.id);
      assert.ok(groupFile);

      destination = group.id;
      await vscode.commands.executeCommand("cursorForgery.moveCodeBookmark", rootFile);
      assert.strictEqual(groupChoices, 2);
      assert.ok(!store.bookmarks.some(item => item.id === rootFile.id));
      await vscode.commands.executeCommand("cursorForgery.removeCodeBookmark", groupFile);
      assert.ok(!store.bookmarks.some(item => item.id === groupFile.id));
    } finally {
      CodeBookmarkStore.prototype.addGroup = addGroup;
      Object.assign(vscode.window, { showInputBox, showQuickPick, showOpenDialog });
      const group = store?.groups.find(item => item.name === groupName);
      if (store && group) {
        for (const bookmark of store.bookmarks.filter(item => item.relativePath === relativePath)) {
          await store.removeBookmark(bookmark.id);
        }
        await store.deleteGroup(group.id);
      }
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("adds a file from Explorer and keeps its tree command usable across checkouts", async function () {
    this.timeout(10_000);
    const folder = vscode.workspace.workspaceFolders?.[0];
    assert.ok(folder);
    const repository = mkdtempSync(path.join(folder.uri.fsPath, "bookmark-fixture-"));
    const relativePath = `${path.basename(repository)}/feature-only.ts`;
    const file = vscode.Uri.joinPath(folder.uri, relativePath);
    const bookmarkName = "Feature entry";
    const git = (...args: string[]) => execFileSync("git", [
      "-c", "user.name=AgentTrail Test", "-c", "user.email=bookmark@example.test",
      "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args,
    ], {
      cwd: repository, stdio: "pipe",
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    });
    let store: CodeBookmarkStore | undefined;
    let tree: CodeBookmarksProvider | undefined;
    try {
      git("init", "--quiet", "--initial-branch=base");
      git("commit", "--quiet", "--allow-empty", "-m", "Base");
      git("switch", "--quiet", "-c", "feature");
      writeFileSync(file.fsPath, "export const feature = true;\n");
      git("add", "feature-only.ts");
      git("commit", "--quiet", "-m", "Add feature file");
      const sentinel = await vscode.window.showTextDocument(vscode.Uri.joinPath(folder.uri, "sample.txt"));

      // Inspect the actual command's workspace state without exposing it through the extension API.
      const addBookmark = CodeBookmarkStore.prototype.addBookmark;
      const { showInputBox } = vscode.window;
      CodeBookmarkStore.prototype.addBookmark = function (...args) {
        store = this;
        return addBookmark.apply(this, args);
      };
      try {
        vscode.window.showInputBox = async () => bookmarkName;
        await vscode.commands.executeCommand("cursorForgery.addCodeBookmark", file);
      } finally {
        CodeBookmarkStore.prototype.addBookmark = addBookmark;
        vscode.window.showInputBox = showInputBox;
      }
      assert.ok(store);
      const provider = new CodeBookmarksProvider(store);
      tree = provider;
      const bookmarkItem = () => {
        const item = provider.getChildren().map(node => provider.getTreeItem(node))
          .find(item => item.contextValue === "codeBookmark" && item.label === bookmarkName);
        assert.ok(item?.command?.arguments);
        const { command, arguments: args } = item.command;
        return { id: item.id, click: () => vscode.commands.executeCommand(command, ...args) };
      };

      const initial = bookmarkItem();
      git("switch", "--quiet", "base");
      assert.ok(!existsSync(file.fsPath));
      const missing = bookmarkItem();
      assert.strictEqual(missing.id, initial.id);
      const messages: string[] = [];
      const { showErrorMessage, showWarningMessage, showInformationMessage } = vscode.window;
      const record = async (message: string) => { messages.push(message); return undefined; };
      try {
        Object.assign(vscode.window, { showErrorMessage: record, showWarningMessage: record, showInformationMessage: record });
        await missing.click();
      } finally {
        Object.assign(vscode.window, { showErrorMessage, showWarningMessage, showInformationMessage });
      }
      assert.deepStrictEqual(messages, []);
      assert.strictEqual(vscode.window.activeTextEditor?.document.uri.toString(), sentinel.document.uri.toString());
      assert.ok(!existsSync(file.fsPath));

      git("switch", "--quiet", "feature");
      const restored = bookmarkItem();
      assert.strictEqual(restored.id, initial.id);
      await restored.click();
      assert.strictEqual(vscode.window.activeTextEditor?.document.uri.toString(), file.toString());
      assert.strictEqual(vscode.window.activeTextEditor?.document.getText(), "export const feature = true;\n");
    } finally {
      tree?.dispose();
      const bookmark = store?.bookmarks.find(saved => saved.relativePath === relativePath);
      if (bookmark) { await store?.removeBookmark(bookmark.id); }
      rmSync(repository, { recursive: true, force: true });
    }
  });
});
