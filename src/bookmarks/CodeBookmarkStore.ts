import { randomUUID } from "crypto";
import { posix } from "path";
import type { Memento, Uri } from "vscode";

export interface BookmarkGroup {
  readonly id: string;
  readonly name: string;
}

export interface CodeBookmark {
  readonly id: string;
  readonly folderKey: string;
  readonly relativePath: string;
  readonly groupId?: string;
  readonly label?: string;
}

interface Bookmarks {
  groups: BookmarkGroup[];
  bookmarks: CodeBookmark[];
}

const storageKey = "cursorForgery.codeBookmarks";

export function bookmarkFolderKey(folder: Uri, workspaceFile: Uri | undefined): string {
  if (!workspaceFile) { return "."; }
  if (workspaceFile.scheme === "untitled" || folder.scheme !== workspaceFile.scheme || folder.authority !== workspaceFile.authority) {
    return folder.toString();
  }
  return posix.relative(posix.dirname(workspaceFile.path), folder.path) || ".";
}

function findFile(bookmarks: readonly CodeBookmark[], folderKey: string, relativePath: string, groupId?: string): CodeBookmark | undefined {
  return bookmarks.find(bookmark => bookmark.folderKey === folderKey && bookmark.relativePath === relativePath && bookmark.groupId === groupId);
}

export class CodeBookmarkStore {
  private state: Bookmarks;
  private pending = Promise.resolve();

  constructor(private readonly storage: Pick<Memento, "get" | "update">) {
    this.state = storage.get<Bookmarks>(storageKey, { groups: [], bookmarks: [] });
  }

  get groups(): readonly BookmarkGroup[] { return this.state.groups; }
  get bookmarks(): readonly CodeBookmark[] { return this.state.bookmarks; }

  getBookmark(folderKey: string, relativePath: string, groupId?: string): CodeBookmark | undefined {
    return findFile(this.bookmarks, folderKey, relativePath, groupId);
  }

  addGroup(name: string): Promise<void> {
    name = name.trim();
    return this.edit(state => {
      if (!name || state.groups.some(group => group.name === name)) { return; }
      state.groups.push({ id: randomUUID(), name });
    });
  }

  renameGroup(id: string, name: string): Promise<void> {
    name = name.trim();
    return this.edit(state => {
      if (!name || state.groups.some(group => group.name === name)) { return; }
      state.groups = state.groups.map(group => group.id === id ? { id, name } : group);
    });
  }

  deleteGroup(id: string): Promise<void> {
    return this.edit(state => {
      state.groups = state.groups.filter(group => group.id !== id);
      state.bookmarks = state.bookmarks
        .filter(bookmark => bookmark.groupId !== id || !findFile(state.bookmarks, bookmark.folderKey, bookmark.relativePath))
        .map(bookmark => bookmark.groupId === id ? { ...bookmark, groupId: undefined } : bookmark);
    });
  }

  addBookmark(folderKey: string, relativePath: string, groupId?: string, label?: string): Promise<void> {
    const name = label?.trim() || undefined;
    return this.edit(state => {
      if (groupId !== undefined && !state.groups.some(group => group.id === groupId)) { return; }
      const existing = findFile(state.bookmarks, folderKey, relativePath, groupId);
      if (!existing) {
        state.bookmarks.push({ id: randomUUID(), folderKey, relativePath, groupId, label: name });
      } else if (name && name !== existing.label) {
        state.bookmarks = state.bookmarks.map(bookmark => bookmark.id === existing.id ? { ...bookmark, label: name } : bookmark);
      }
    });
  }

  async mergeBookmarks(
    groups: readonly string[],
    bookmarks: readonly { folderKey: string; relativePath: string; label?: string; group?: string }[],
  ): Promise<{ addedGroups: number; addedBookmarks: number; skippedBookmarks: number }> {
    const result = { addedGroups: 0, addedBookmarks: 0, skippedBookmarks: 0 };
    await this.edit(state => {
      const groupIds = new Map(state.groups.map(group => [group.name, group.id]));
      for (const name of groups) {
        if (groupIds.has(name)) { continue; }
        const id = randomUUID();
        state.groups.push({ id, name });
        groupIds.set(name, id);
        result.addedGroups++;
      }

      const fileKey = ({ folderKey, relativePath, groupId }: Omit<CodeBookmark, "id">) =>
        JSON.stringify([groupId, folderKey, relativePath]);
      const fileKeys = new Set(state.bookmarks.map(fileKey));
      for (const { folderKey, relativePath, label, group } of bookmarks) {
        const groupId = group === undefined ? undefined : groupIds.get(group);
        const bookmark = { folderKey, relativePath, label, groupId };
        const key = fileKey(bookmark);
        if (fileKeys.has(key)) {
          result.skippedBookmarks++;
          continue;
        }
        state.bookmarks.push({ ...bookmark, id: randomUUID() });
        fileKeys.add(key);
        result.addedBookmarks++;
      }
    });
    return result;
  }

  moveBookmark(id: string, groupId?: string): Promise<void> {
    return this.edit(state => {
      const bookmark = state.bookmarks.find(item => item.id === id);
      if (!bookmark || bookmark.groupId === groupId) { return; }
      if (groupId !== undefined && !state.groups.some(group => group.id === groupId)) { return; }
      if (findFile(state.bookmarks, bookmark.folderKey, bookmark.relativePath, groupId)) {
        state.bookmarks = state.bookmarks.filter(item => item.id !== id);
      } else {
        state.bookmarks = state.bookmarks.map(item => item.id === id ? { ...item, groupId } : item);
      }
    });
  }

  removeBookmark(id: string): Promise<void> {
    return this.edit(state => {
      state.bookmarks = state.bookmarks.filter(bookmark => bookmark.id !== id);
    });
  }

  private edit(change: (draft: Bookmarks) => void): Promise<void> {
    const saved = this.pending.then(async () => {
      const next = { groups: [...this.groups], bookmarks: [...this.bookmarks] };
      change(next);
      await this.storage.update(storageKey, next);
      this.state = next;
    });
    this.pending = saved.catch(() => {});
    return saved;
  }
}
