import * as path from "path";
import * as vscode from "vscode";
import { bookmarkFolderKey, BookmarkGroup, CodeBookmark, CodeBookmarkStore } from "../bookmarks/CodeBookmarkStore";
import { localize } from "../localize";

type BookmarkNode = BookmarkGroup | CodeBookmark;

export function resolveBookmarkUri(bookmark: CodeBookmark): vscode.Uri | undefined {
  const folder = vscode.workspace.workspaceFolders?.find(item =>
    bookmarkFolderKey(item.uri, vscode.workspace.workspaceFile) === bookmark.folderKey);
  return folder && vscode.Uri.joinPath(folder.uri, bookmark.relativePath);
}

export class CodeBookmarksProvider implements vscode.TreeDataProvider<BookmarkNode>, vscode.Disposable {
  private readonly changes = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changes.event;

  constructor(private readonly store: CodeBookmarkStore) {}

  getChildren(parent?: BookmarkNode): BookmarkNode[] {
    if (parent && "relativePath" in parent) { return []; }
    const files = this.store.bookmarks.filter(bookmark => bookmark.groupId === parent?.id);
    return parent ? files : [...this.store.groups, ...files];
  }

  getTreeItem(node: BookmarkNode): vscode.TreeItem {
    if ("name" in node) {
      const item = new vscode.TreeItem(node.name, vscode.TreeItemCollapsibleState.Expanded);
      item.id = node.id;
      item.contextValue = "bookmarkGroup";
      item.iconPath = vscode.ThemeIcon.Folder;
      return item;
    }

    const uri = resolveBookmarkUri(node);
    const displayPath = uri ? vscode.workspace.asRelativePath(uri) : node.relativePath;
    const fileName = path.posix.basename(node.relativePath);
    const item = new vscode.TreeItem(node.label ?? fileName);
    item.id = node.id;
    item.contextValue = "codeBookmark";
    item.resourceUri = uri;
    item.iconPath = vscode.ThemeIcon.File;
    item.description = displayPath;
    item.tooltip = displayPath;
    item.command = {
      command: "cursorForgery.openCodeBookmark",
      title: localize("Open File", "打开文件"),
      arguments: [node],
    };
    return item;
  }

  refresh(): void { this.changes.fire(); }
  dispose(): void { this.changes.dispose(); }
}
