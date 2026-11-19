import * as assert from "assert";
import { readFileSync } from "fs";
import * as path from "path";

const root = path.resolve(__dirname, "../../..");

function readMessages(filename: string): Record<string, string> {
  const value: unknown = JSON.parse(readFileSync(path.join(root, filename), "utf8"));
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  const messages: Record<string, string> = {};
  for (const [key, message] of Object.entries(value)) {
    assert.strictEqual(typeof message, "string");
    assert.ok(typeof message === "string" && message.length > 0);
    messages[key] = message;
  }
  return messages;
}

suite("Localization manifest", () => {
  test("exposes only commands and welcome actions in the selected plugin language", () => {
    const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).contributes;
    const labels = readMessages("package.nls.json");
    assert.strictEqual(manifest.configuration.properties["agentTrail.language"].default, "zh-CN");
    assert.strictEqual(labels["view.changes"], "Agent 变更");
    const keys = [...readFileSync(path.join(root, "package.json"), "utf8").matchAll(/%([^%"]+)%/g)].map((match) => match[1]);
    assert.deepStrictEqual([...new Set(keys)].sort(), Object.keys(labels).sort());
    const palette = manifest.menus.commandPalette as { command: string; when: string }[];
    for (const { command, title } of manifest.commands) {
      if (command.endsWith(".en") || command === "cursorForgery.switchLanguage") { continue; }
      const english = manifest.commands.find((entry: { command: string }) => entry.command === command + ".en");
      assert.ok(english && labels[english.title.slice(1, -1)] && labels[title.slice(1, -1)]);
      const when = palette.find((entry) => entry.command === command)?.when;
      assert.ok(when === "false" || when === "config.agentTrail.language != en");
      assert.strictEqual(palette.find((entry) => entry.command === english.command)?.when,
        when === "false" ? "false" : "config.agentTrail.language == en");
    }
    for (const row of manifest.viewsWelcome) {
      const key = row.contents.slice(1, -1);
      if (key.endsWith(".en")) { continue; }
      const english = manifest.viewsWelcome.find((item: { contents: string }) => item.contents === "%" + key + ".en%");
      assert.strictEqual(english.when, row.when.replace("!= en", "== en"));
      assert.deepStrictEqual(labels[key].match(/command:[^)]+/g), labels[key + ".en"].match(/command:[^)]+/g));
    }
  });
});
