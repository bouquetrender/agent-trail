import { posix } from "path";
import { TextDecoder } from "util";
import * as vscode from "vscode";
import { BookmarkFile, makeBookmarkFile, parseBookmarkFile } from "../bookmarks/BookmarkFile";
import { bookmarkFolderKey, CodeBookmarkStore } from "../bookmarks/CodeBookmarkStore";
import { localize } from "../localize";

const filters = { JSON: ["json"] };

function folderKey(folder: vscode.WorkspaceFolder): string {
  return bookmarkFolderKey(folder.uri, vscode.workspace.workspaceFile);
}

function exportRootNames(store: CodeBookmarkStore, folders: readonly vscode.WorkspaceFolder[]): Map<string, string> {
  const keys = new Set(store.bookmarks.map(bookmark => bookmark.folderKey));
  const names = new Map<string, string>();
  if (folders.length === 1 && [...keys].every(key => key === folderKey(folders[0]))) { return names; }

  const current = new Map(folders.map(folder => [folderKey(folder), folder]));
  const used = new Set<string>();
  for (const key of keys) {
    const folder = current.get(key);
    const rootPath = folder?.uri.path ?? (/^[\w+.-]+:\/\//.test(key) ? vscode.Uri.parse(key).path : key);
    const baseName = folder?.name || posix.basename(rootPath) || "workspace";
    // Include the parent when two workspace folders share a display name.
    const parent = posix.basename(posix.dirname(rootPath));
    const hint = parent && folders.filter(item => item.name === baseName).length > 1 ? `${parent}/${baseName}` : baseName;
    let name = hint;
    for (let suffix = 2; used.has(name); suffix++) { name = `${hint} (${suffix})`; }
    names.set(key, name);
    used.add(name);
  }
  return names;
}

async function importRootKeys(file: BookmarkFile, folders: readonly vscode.WorkspaceFolder[]) {
  const sources = new Set(file.bookmarks.map(bookmark => bookmark.root));
  const keys = new Map<string | undefined, string>();
  for (const source of sources) {
    const matches = folders.filter(folder => folder.name === source);
    let folder = matches.length === 1 ? matches[0] : undefined;
    if (!folder && sources.size === 1 && folders.length === 1) { folder = folders[0]; }
    if (!folder) {
      const selected = await vscode.window.showQuickPick(folders.map(item => ({
        label: item.name, description: item.uri.fsPath, folder: item,
      })), {
        title: source
          ? localize(`Choose a workspace folder for “${source}”`, `为“${source}”选择目标工作区文件夹`)
          : localize("Choose a workspace folder for the imported bookmarks", "为导入的书签选择工作区文件夹"),
      });
      if (!selected) { return; }
      folder = selected.folder;
    }
    keys.set(source, folderKey(folder));
  }
  return keys;
}

export async function exportCodeBookmarks(store: CodeBookmarkStore): Promise<void> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders?.length) { return; }
  const target = await vscode.window.showSaveDialog({
    title: localize("Export Code Bookmarks", "导出代码书签"),
    defaultUri: vscode.Uri.joinPath(folders[0].uri, "agenttrail-bookmarks.json"),
    filters,
  });
  if (!target) { return; }
  const file = makeBookmarkFile(store.groups, store.bookmarks, exportRootNames(store, folders));
  await vscode.workspace.fs.writeFile(target, Buffer.from(JSON.stringify(file, null, 2) + "\n", "utf8"));
  void vscode.window.showInformationMessage(localize(
    `Exported ${file.groups.length} groups and ${file.bookmarks.length} bookmarks.`,
    `已导出 ${file.groups.length} 个分组、${file.bookmarks.length} 个书签。`,
  ));
}

export async function importCodeBookmarks(store: CodeBookmarkStore, refresh: () => void): Promise<void> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders?.length) { return; }
  const selected = await vscode.window.showOpenDialog({
    title: localize("Import Code Bookmarks", "导入代码书签"),
    defaultUri: folders[0].uri,
    filters, canSelectFiles: true, canSelectFolders: false, canSelectMany: false,
  });
  if (!selected?.length) { return; }
  const bytes = await vscode.workspace.fs.readFile(selected[0]);
  const file = parseBookmarkFile(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  const roots = await importRootKeys(file, folders);
  if (!roots) { return; }
  const result = await store.mergeBookmarks(file.groups, file.bookmarks.map(bookmark => ({
    folderKey: roots.get(bookmark.root)!, relativePath: bookmark.path, label: bookmark.name, group: bookmark.group,
  })));
  refresh();
  void vscode.window.showInformationMessage(localize(
    `Imported ${result.addedGroups} new groups and ${result.addedBookmarks} new bookmarks. Skipped ${result.skippedBookmarks} duplicates.`,
    `已新增 ${result.addedGroups} 个分组、${result.addedBookmarks} 个书签，跳过 ${result.skippedBookmarks} 个重复书签。`,
  ));
}
