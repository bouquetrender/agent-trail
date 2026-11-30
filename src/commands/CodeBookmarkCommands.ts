import * as path from "path";
import * as vscode from "vscode";
import { bookmarkFolderKey, BookmarkGroup, CodeBookmark, CodeBookmarkStore } from "../bookmarks/CodeBookmarkStore";
import { localize } from "../localize";
import { resolveBookmarkUri } from "../ui/CodeBookmarksProvider";
import { exportCodeBookmarks, importCodeBookmarks } from "./BookmarkFileCommands";

async function isFile(uri: vscode.Uri): Promise<boolean> {
  try {
    const stat = await vscode.workspace.fs.stat(uri);
    return (stat.type & vscode.FileType.File) !== 0;
  } catch (error) {
    if (error instanceof vscode.FileSystemError && ["FileNotFound", "FileNotADirectory"].includes(error.code)) {
      return false;
    }
    throw error;
  }
}

function activeTabUri(): vscode.Uri | undefined {
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  if (input instanceof vscode.TabInputText || input instanceof vscode.TabInputCustom || input instanceof vscode.TabInputNotebook) {
    return input.uri;
  }
  if (input instanceof vscode.TabInputTextDiff || input instanceof vscode.TabInputNotebookDiff) {
    return input.modified;
  }
}

async function workspaceFile(uri?: vscode.Uri) {
  const folder = uri && vscode.workspace.getWorkspaceFolder(uri);
  if (uri && folder && await isFile(uri)) { return { uri, folder }; }
}

async function openBookmark(bookmark: CodeBookmark): Promise<void> {
  const uri = resolveBookmarkUri(bookmark);
  if (!uri || !await isFile(uri)) { return; }
  const group = vscode.window.tabGroups.all.find(group => group.tabs.some(tab =>
    tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === uri.toString()));
  await vscode.commands.executeCommand("vscode.open", uri, { viewColumn: group?.viewColumn, preview: false });
}

export function registerCodeBookmarkCommands(store: CodeBookmarkStore, refresh: () => void): vscode.Disposable {
  const showFileError = (error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error);
    void vscode.window.showErrorMessage(localize(`Code bookmarks: ${message}`, `代码书签：${message}`));
  };
  const save = async (change: Promise<void>): Promise<void> => {
    await change;
    refresh();
  };

  const pickGroup = () => vscode.window.showQuickPick([
    { label: localize("Ungrouped", "未分组"), id: undefined },
    ...store.groups.map(group => ({ label: group.name, id: group.id })),
  ], { title: localize("Choose a bookmark group", "选择书签分组") });

  const addBookmark = async (resource?: vscode.Uri, group?: BookmarkGroup): Promise<void> => {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders?.length) { return; }
    let file = await workspaceFile(resource ?? activeTabUri());
    if (!file && !resource) {
      const selected = await vscode.window.showOpenDialog({
        defaultUri: folders[0].uri,
        title: localize("Add File Bookmark", "添加文件书签"),
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
      });
      if (!selected?.length) { return; }
      file = await workspaceFile(selected[0]);
    }
    if (!file) {
      void vscode.window.showInformationMessage(localize("Choose a file inside the current workspace.", "请选择当前工作区内的文件。"));
      return;
    }
    let groupId = group?.id;
    if (!groupId && store.groups.length) {
      const selected = await pickGroup();
      if (!selected) { return; }
      groupId = selected.id;
    }
    const folderKey = bookmarkFolderKey(file.folder.uri, vscode.workspace.workspaceFile);
    const relativePath = vscode.workspace.asRelativePath(file.uri, false).split(path.sep).join("/");
    const existing = store.getBookmark(folderKey, relativePath, groupId);
    const label = await vscode.window.showInputBox({
      title: localize("Bookmark name", "书签名称"),
      prompt: vscode.workspace.asRelativePath(file.uri),
      value: existing?.label ?? path.posix.basename(relativePath),
      validateInput: value => value.trim() ? undefined : localize("Enter a bookmark name.", "请输入书签名称。"),
    });
    if (label?.trim()) { await save(store.addBookmark(folderKey, relativePath, groupId, label)); }
  };

  const editGroupName = async (group?: BookmarkGroup): Promise<void> => {
    const name = await vscode.window.showInputBox({
      title: group ? localize("Rename Bookmark Group", "重命名书签分组") : localize("New Bookmark Group", "新建书签分组"),
      prompt: localize("Group name", "分组名称"),
      value: group?.name,
      validateInput: value => {
        if (!value.trim()) { return localize("Enter a group name.", "请输入分组名称。"); }
        if (store.groups.some(item => item.id !== group?.id && item.name === value.trim())) {
          return localize("A group with this name already exists.", "已有同名分组。");
        }
      },
    });
    if (name) { await save(group ? store.renameGroup(group.id, name) : store.addGroup(name)); }
  };

  return vscode.Disposable.from(
    vscode.commands.registerCommand("cursorForgery.importCodeBookmarks", () => importCodeBookmarks(store, refresh).catch(showFileError)),
    vscode.commands.registerCommand("cursorForgery.exportCodeBookmarks", () => exportCodeBookmarks(store).catch(showFileError)),
    vscode.commands.registerCommand("cursorForgery.openCodeBookmark", openBookmark),
    vscode.commands.registerCommand("cursorForgery.addCodeBookmark", target =>
      addBookmark(target instanceof vscode.Uri ? target : undefined)),
    vscode.commands.registerCommand("cursorForgery.addCodeBookmarkToGroup", (group: BookmarkGroup) => addBookmark(undefined, group)),
    vscode.commands.registerCommand("cursorForgery.addBookmarkGroup", () => editGroupName()),
    vscode.commands.registerCommand("cursorForgery.renameBookmarkGroup", editGroupName),
    vscode.commands.registerCommand("cursorForgery.deleteBookmarkGroup", async (group: BookmarkGroup) => {
      const remove = localize("Delete Group", "删除分组");
      const answer = await vscode.window.showWarningMessage(
        localize(`Delete “${group.name}” and move its bookmarks to Ungrouped?`, `删除“${group.name}”并将其中的书签移至未分组？`),
        { modal: true }, remove,
      );
      if (answer === remove) { await save(store.deleteGroup(group.id)); }
    }),
    vscode.commands.registerCommand("cursorForgery.moveCodeBookmark", async (bookmark: CodeBookmark) => {
      const selected = await pickGroup();
      if (selected) { await save(store.moveBookmark(bookmark.id, selected.id)); }
    }),
    vscode.commands.registerCommand("cursorForgery.removeCodeBookmark", (bookmark: CodeBookmark) => save(store.removeBookmark(bookmark.id))),
  );
}
