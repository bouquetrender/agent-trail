import { localize } from "../localize";
import type { BookmarkGroup, CodeBookmark } from "./CodeBookmarkStore";

interface FileBookmark {
  path: string;
  name?: string;
  group?: string;
  root?: string;
}

export interface BookmarkFile {
  version: 1;
  groups: string[];
  bookmarks: FileBookmark[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isName(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isRelativeFilePath(value: unknown): value is string {
  if (typeof value !== "string" || value.includes("\\") || value.includes("\0")) { return false; }
  // A colon within a POSIX filename is valid. Drive prefixes and URI prefixes are ambiguous.
  if (/^(?:[a-z]:|[a-z][a-z0-9+.-]*:\/|(?:file|https?|ftp|data|mailto|vscode(?:-remote)?|command|untitled):)/i.test(value)) {
    return false;
  }
  return value.split("/").every(part => part !== "" && part.trimEnd() !== "." && part.trimEnd() !== "..");
}

function readBookmarkFile(value: unknown): BookmarkFile {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.groups) || !Array.isArray(value.bookmarks)) {
    throw new Error(localize(
      "Expected a version 1 bookmark file with groups and bookmarks arrays.",
      "书签文件应使用版本 1，并包含 groups 和 bookmarks 两个数组。",
    ));
  }
  const groupNames = new Set<string>();
  for (const group of value.groups) {
    if (!isName(group) || groupNames.has(group)) {
      throw new Error(localize("Group names must be nonempty and unique.", "分组名称不能为空或重复。"));
    }
    groupNames.add(group);
  }
  const bookmarks = value.bookmarks.map((entry: unknown, index: number): FileBookmark => {
    const number = index + 1;
    if (!isRecord(entry) || !isRelativeFilePath(entry.path)) {
      throw new Error(localize(
        `Bookmark ${number} must have a workspace-relative file path using forward slashes.`,
        `第 ${number} 个书签的 path 应为使用正斜杠的工作区相对文件路径。`,
      ));
    }
    const bookmark: FileBookmark = { path: entry.path };
    for (const field of ["name", "group", "root"] as const) {
      const label = entry[field];
      if (label === undefined) { continue; }
      if (!isName(label)) {
        throw new Error(localize(
          `The ${field} field of bookmark ${number} must be a nonempty string.`,
          `第 ${number} 个书签的 ${field} 应为非空字符串。`,
        ));
      }
      if (field === "group" && !groupNames.has(label)) {
        throw new Error(localize(
          `Bookmark ${number} refers to a group missing from the groups array.`,
          `第 ${number} 个书签引用的分组未列在 groups 数组中。`,
        ));
      }
      bookmark[field] = label;
    }
    return bookmark;
  });
  return { version: 1, groups: [...groupNames], bookmarks };
}

export function parseBookmarkFile(text: string): BookmarkFile {
  let value: unknown;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error(localize("The bookmark file contains invalid JSON.", "书签文件的 JSON 语法有误。"));
  }
  return readBookmarkFile(value);
}

export function makeBookmarkFile(
  groups: readonly BookmarkGroup[],
  bookmarks: readonly CodeBookmark[],
  rootNames: ReadonlyMap<string, string>,
): BookmarkFile {
  const names = new Map(groups.map(group => [group.id, group.name]));
  return readBookmarkFile({
    version: 1,
    groups: groups.map(group => group.name),
    bookmarks: bookmarks.map(bookmark => ({
      path: bookmark.relativePath,
      name: bookmark.label,
      group: bookmark.groupId === undefined ? undefined : names.get(bookmark.groupId),
      root: rootNames.get(bookmark.folderKey),
    })),
  });
}
