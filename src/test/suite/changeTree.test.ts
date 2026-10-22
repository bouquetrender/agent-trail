import * as assert from "assert";
import * as path from "path";
import * as vscode from "vscode";
import { computeHunks } from "../../diff/computeHunks";
import { DiffService } from "../../diff/DiffService";
import { MemoryBaselineStore } from "../../session/MemoryBaselineStore";
import { ChangeTreeProvider, FileChangeItem, HunkChangeItem } from "../../ui/ChangeTreeProvider";

suite("Change tree presentation", () => {
  test("keeps filenames visible and uses the shortest distinct directory for duplicate names", () => {
    const store = new MemoryBaselineStore();
    const diffs = new DiffService(store);
    const tree = new ChangeTreeProvider(diffs);
    try {
      for (const filename of ["feature-a/shared/source.ts", "feature-b/shared/source.ts", "feature-a/unique.ts"]) {
        diffs.recordConfirmedChange(vscode.Uri.file(path.join("/workspace", filename)), "before\n", "after\nextra\n");
      }
      const history = tree.getChildren()[1];
      const files = tree.getChildren(history) as FileChangeItem[];
      const duplicates = files.filter((file) => file.label === "source.ts");
      assert.strictEqual(duplicates.length, 2);
      assert.ok(duplicates.some((file) => file.description === `+2 −1 · 1 hunk · ${path.join("feature-a", "shared")}`));
      assert.ok(duplicates.some((file) => file.description === `+2 −1 · 1 hunk · ${path.join("feature-b", "shared")}`));
      const unique = files.find((file) => file.label === "unique.ts");
      assert.ok(unique);
      assert.strictEqual(unique.description, "+2 −1 · 1 hunk");
      assert.ok(String(unique.tooltip).includes(unique.uri.fsPath));
      assert.strictEqual((unique.iconPath as vscode.ThemeIcon).id, "file");
    } finally {
      tree.dispose();
      diffs.dispose();
      store.clear();
    }
  });

  test("labels insertion ranges and pure deletions without inventing current-file lines", () => {
    const uri = vscode.Uri.file("/workspace/source.ts");
    const insert = computeHunks(uri.toString(), "keep\n", "keep\nfirst\nsecond\n")[0];
    const deletion = computeHunks(uri.toString(), "keep\nfirst\nsecond\n", "keep\n")[0];
    assert.strictEqual(new HunkChangeItem(uri, insert).label, "L2–3 · +2 −0");
    const item = new HunkChangeItem(uri, deletion);
    assert.strictEqual(item.label, "L2–3 (deleted) · +0 −2");
    assert.ok(String(item.tooltip).includes("@@ -2,2 +2,0 @@"));
    assert.strictEqual(item.hunkId, deletion.id);
  });
});
