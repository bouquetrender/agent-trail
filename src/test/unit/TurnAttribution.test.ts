import * as assert from "assert";
import { computeHunks } from "../../diff/computeHunks";
import { TurnAttribution } from "../../diff/TurnAttribution";

suite("Turn review attribution", () => {
  const uri = "file:///sample";
  const diff = (before: string, after: string) => computeHunks(uri, before, after);
  const baseline = "a\nb\nc\nd\ne\n";

  test("isolates separate edits and retains both contributors when a hunk is rewritten", () => {
    const index = new TurnAttribution();
    const a = baseline.replace("a", "A");
    const b = a.replace("e\n", "E\n");
    const c = b.replace("A", "X");
    function record(before: string, after: string, turn: string) {
      index.record(uri, diff(baseline, before), diff(before, after), diff(baseline, after), turn, "event-" + turn);
      return diff(baseline, after).map((hunk) => [...index.get(hunk)!]);
    }
    assert.deepStrictEqual(record(baseline, a, "1"), [["1"]]);
    assert.deepStrictEqual(record(a, b, "2"), [["1"], ["2"]]);
    assert.deepStrictEqual(record(b, c, "2"), [["1", "2"], ["2"]]);
    assert.deepStrictEqual(record(c, b, "2"), [["1", "2"], ["2"]]);
    index.clear();
    assert.strictEqual(index.get(diff(baseline, b)[0]), undefined);
  });

  test("preserves ownership when acceptance or rejection shifts the next hunk's lines", () => {
    const index = new TurnAttribution();
    const a = "new\n" + baseline;
    const b = a.replace("e\n", "E\n");
    const old = diff(baseline, b);
    index.record(uri, [], diff(baseline, a), diff(baseline, a), "1", "event-1");
    index.record(uri, diff(baseline, a), diff(a, b), old, "2", "event-2");
    assert.deepStrictEqual([...index.get(diff(a, b)[0])!], ["2"]);
    const afterReject = diff(baseline, b.slice(4));
    index.afterReject(uri, old, afterReject);
    assert.deepStrictEqual([...index.get(afterReject[0])!], ["2"]);
  });
});
