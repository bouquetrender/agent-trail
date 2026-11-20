import * as vscode from "vscode";
import { localize } from "../localize";
import type { DiffService } from "../diff/DiffService";

function hunkAnchor(document: vscode.TextDocument, newStartLine: number): vscode.Range {
  const line = Math.min(newStartLine, document.lineCount - 1);
  return new vscode.Range(line, 0, line, 0);
}

export class HunkCodeLensProvider
  implements vscode.CodeLensProvider, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  private readonly diffSubscription: vscode.Disposable;
  private readonly visibleEditorsSubscription: vscode.Disposable;
  private readonly hunkHighlight = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    light: { backgroundColor: "rgba(79, 70, 229, 0.10)" },
    dark: { backgroundColor: "rgba(167, 139, 250, 0.16)" },
  });

  readonly onDidChangeCodeLenses = this.changeEmitter.event;

  constructor(private readonly diffs: DiffService) {
    this.diffSubscription = diffs.onDidChange(() => {
      this.updateHighlights();
      this.changeEmitter.fire();
    });
    this.visibleEditorsSubscription = vscode.window.onDidChangeVisibleTextEditors(() => this.updateHighlights());
    this.updateHighlights();
  }

  private updateHighlights(): void {
    for (const editor of vscode.window.visibleTextEditors) {
      const { document } = editor;
      if (document.uri.scheme !== "file") { continue; }
      const hunks = this.diffs.get(document.uri)?.hunks ?? [];
      const ranges = hunks.map((hunk) => {
        const start = hunkAnchor(document, hunk.newStartLine).start;
        const endLine = Math.min(start.line + Math.max(hunk.newLineCount - 1, 0), document.lineCount - 1);
        return new vscode.Range(start, document.lineAt(endLine).range.end);
      });
      editor.setDecorations(this.hunkHighlight, ranges);
    }
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const fileDiff = this.diffs.get(document.uri);
    if (!fileDiff) {
      return [];
    }

    return fileDiff.hunks.flatMap((hunk) => {
      const range = hunkAnchor(document, hunk.newStartLine);
      const args: [string, string] = [hunk.uri, hunk.id];
      return [
        new vscode.CodeLens(range, {
          title: localize("$(diff) Before ↔ After", "$(diff) 修改前 ↔ 修改后"),
          command: "cursorForgery.openHunkDiff",
          arguments: args,
        }),
        new vscode.CodeLens(range, {
          title: localize("$(check) Accept", "$(check) 接受"),
          command: "cursorForgery.acceptHunk",
          arguments: args,
        }),
        new vscode.CodeLens(range, {
          title: localize("$(discard) Reject", "$(discard) 拒绝"),
          command: "cursorForgery.rejectHunk",
          arguments: args,
        }),
      ];
    });
  }

  refresh(): void { this.changeEmitter.fire(); }

  dispose(): void {
    this.diffSubscription.dispose();
    this.visibleEditorsSubscription.dispose();
    this.hunkHighlight.dispose();
    this.changeEmitter.dispose();
  }
}
