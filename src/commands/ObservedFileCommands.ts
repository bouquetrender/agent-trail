import * as vscode from "vscode";
import type { DiffService } from "../diff/DiffService";
import { localize } from "../localize";
import type { BaselineStore } from "../session/BaselineStore";
import { readTextFile } from "../session/readTextFile";
import type { BaselineContentProvider } from "../ui/BaselineContentProvider";

export class ObservedFileCommands {
  constructor(private readonly diffs: DiffService, private readonly store: BaselineStore,
    private readonly provider: BaselineContentProvider) {}

  async open(key: string, eventId: string, compare: boolean): Promise<void> {
    const event = this.diffs.getObservation(key, eventId);
    if (event?.id !== eventId) { return; }
    const uri = vscode.Uri.parse(key);
    let stat: vscode.FileStat | undefined;
    try { stat = await vscode.workspace.fs.stat(uri); }
    catch (error) {
      if (!(error instanceof vscode.FileSystemError && error.code === "FileNotFound")) { throw error; }
    }
    if (stat && ((stat.type & vscode.FileType.File) === 0 || (stat.type & vscode.FileType.SymbolicLink) !== 0)) {
      void vscode.window.showInformationMessage(localize("This path is not a regular file.", "该路径当前没有可打开的普通文件。"));
      return;
    }
    if (!stat && !compare) {
      void vscode.window.showInformationMessage(localize("File deleted. Use Compare to see its baseline.", "文件已删除，点击「对比」可查看删除前的内容。"));
      return;
    }
    const baseline = await this.store.get(uri).catch(() => undefined);
    const hasBaseline = baseline !== undefined && !baseline.includes("\0");
    const text = stat ? await readTextFile(uri) : undefined;
    if (compare) {
      const added = event.type === "file-created" && !this.store.has(uri) && !!stat;
      if ((!hasBaseline && !added) || (stat && text === undefined)) {
        void vscode.window.showInformationMessage(localize("A text comparison is unavailable for this file.", "此文件缺少可比较的文本内容或审查基线。"));
        return;
      }
      const left = added ? this.provider.emptyUri(uri) : this.provider.createUri(uri);
      const right = stat ? uri : this.provider.emptyUri(uri);
      const title = vscode.workspace.asRelativePath(uri) + localize(" (Review baseline ↔ Current file)", "（审查基线 ↔ 当前文件）");
      await vscode.commands.executeCommand("vscode.diff", left, right, title, { preview: true });
      return;
    }
    if (text === undefined) {
      await vscode.commands.executeCommand("vscode.open", uri);
      return;
    }
    const document = await vscode.workspace.openTextDocument(uri);
    const oldLines = hasBaseline ? baseline.split(/\r?\n/) : [];
    let line = 0;
    while (line < oldLines.length && line < document.lineCount && document.lineAt(line).text === oldLines[line]) { line++; }
    if (line === document.lineCount && oldLines.length === line) { line = 0; }
    line = Math.min(line, document.lineCount - 1);
    await vscode.window.showTextDocument(document, { preview: false, selection: new vscode.Range(line, 0, line, 0) });
  }
}
