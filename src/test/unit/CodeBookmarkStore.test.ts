import * as assert from "assert";
import { CodeBookmarkStore } from "../../bookmarks/CodeBookmarkStore";

class MemoryWorkspaceState {
  private readonly data = new Map<string, unknown>();

  get<T>(key: string): T | undefined;
  get<T>(key: string, fallback: T): T;
  get<T>(key: string, fallback?: T): T | undefined {
    return this.data.has(key) ? this.data.get(key) as T : fallback;
  }

  async update(key: string, value: unknown): Promise<void> {
    await Promise.resolve();
    this.data.set(key, JSON.parse(JSON.stringify(value)));
  }
}

suite("Code bookmark storage", () => {
  test("restores concurrent changes in the same workspace and isolates other workspaces", async () => {
    const workspace = new MemoryWorkspaceState();
    const store = new CodeBookmarkStore(workspace);
    await Promise.all([
      store.addGroup("One"),
      store.addGroup(" Two "),
      store.addBookmark("frontend", "src/index.ts"),
      store.addBookmark("backend", "src/index.ts"),
    ]);

    const restored = new CodeBookmarkStore(workspace);
    assert.deepStrictEqual(restored.groups.map(group => group.name), ["One", "Two"]);
    assert.deepStrictEqual(restored.bookmarks.map(file => file.folderKey), ["frontend", "backend"]);
    const other = new CodeBookmarkStore(new MemoryWorkspaceState());
    assert.deepStrictEqual(other.groups, []);
    assert.deepStrictEqual(other.bookmarks, []);
  });

  test("preserves files across group rename and deletion and merges duplicate root entries", async () => {
    const store = new CodeBookmarkStore(new MemoryWorkspaceState());
    await store.addGroup("Feature");
    const groupId = store.groups[0].id;
    await store.addBookmark(".", "src/shared.ts");
    const rootId = store.bookmarks[0].id;
    await store.addBookmark(".", "src/shared.ts", groupId);
    await store.addBookmark(".", "src/shared.ts", groupId);
    await store.addBookmark(".", "src/unique.ts", groupId);
    assert.strictEqual(store.bookmarks.length, 3);

    await store.renameGroup(groupId, "Release");
    assert.deepStrictEqual(store.groups, [{ id: groupId, name: "Release" }]);
    assert.strictEqual(store.bookmarks.filter(file => file.groupId === groupId).length, 2);
    await store.deleteGroup(groupId);
    assert.deepStrictEqual(store.groups, []);
    assert.deepStrictEqual(store.bookmarks.map(file => file.relativePath), ["src/shared.ts", "src/unique.ts"]);
    assert.strictEqual(store.bookmarks[0].id, rootId);
    assert.ok(store.bookmarks.every(file => file.groupId === undefined));
  });

  test("moves a bookmark into a group and keeps the destination entry when merging", async () => {
    const store = new CodeBookmarkStore(new MemoryWorkspaceState());
    await store.addGroup("Work");
    const groupId = store.groups[0].id;
    await store.addBookmark(".", "entry.ts");
    const firstId = store.bookmarks[0].id;
    await store.moveBookmark(firstId, groupId);
    assert.strictEqual(store.bookmarks[0].groupId, groupId);
    await store.addBookmark(".", "entry.ts");
    const rootId = store.bookmarks[1].id;
    await store.moveBookmark(firstId);
    assert.deepStrictEqual(store.bookmarks.map(file => file.id), [rootId]);
    await store.removeBookmark(rootId);
    assert.deepStrictEqual(store.bookmarks, []);
  });

  test("rejects a failed write without publishing it or blocking the next edit", async () => {
    const storage = new MemoryWorkspaceState();
    const update = storage.update.bind(storage);
    storage.update = async () => {
      storage.update = update;
      throw new Error("write failed");
    };
    const store = new CodeBookmarkStore(storage);
    const failed = store.addGroup("Failed");
    const succeeded = store.addGroup("Saved");
    await assert.rejects(failed, /write failed/);
    await succeeded;
    assert.deepStrictEqual(store.groups.map(group => group.name), ["Saved"]);
    assert.deepStrictEqual(new CodeBookmarkStore(storage).groups, store.groups);
  });
});
