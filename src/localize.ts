import * as vscode from "vscode";

export function localize(english: string, chinese: string): string {
  return vscode.workspace.getConfiguration("agentTrail").get<string>("language") === "en" ? english : chinese;
}
