import * as vscode from 'vscode';
import {
  buildTree,
  projectDescription,
  sessionDescription,
  sessionLabel,
  sessionTooltip,
  statusIcon,
  type ProjectGroup,
  type Session,
} from './model';

export type Node = { kind: 'project'; group: ProjectGroup } | { kind: 'session'; session: Session };

export class SessionTreeProvider implements vscode.TreeDataProvider<Node> {
  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;

  private sessions: Session[] = [];
  private groups: ProjectGroup[] = [];

  /** Replace the data. `sessions` is the full list; filtering happens here. */
  setSessions(sessions: Session[]): void {
    this.sessions = sessions;
    this.rebuild();
  }

  /** Re-apply settings (e.g. currentWorkspaceOnly) to the current data. */
  rebuild(): void {
    const config = vscode.workspace.getConfiguration('chronicle');
    this.groups = buildTree(this.sessions, {
      currentWorkspaceOnly: config.get<boolean>('currentWorkspaceOnly', false),
      workspaceFolders: (vscode.workspace.workspaceFolders ?? [])
        .filter((f) => f.uri.scheme === 'file')
        .map((f) => f.uri.fsPath),
    });
    this.changed.fire(undefined);
  }

  getTreeItem(node: Node): vscode.TreeItem {
    const now = Date.now();
    if (node.kind === 'project') {
      const g = node.group;
      const item = new vscode.TreeItem(g.name, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `project:${g.key}`;
      item.description = projectDescription(g);
      item.tooltip = g.repositoryPath ?? 'Sessions without a project';
      item.iconPath = new vscode.ThemeIcon(g.activeCount ? 'folder-active' : 'folder');
      item.contextValue = 'project';
      return item;
    }
    const s = node.session;
    const item = new vscode.TreeItem(sessionLabel(s), vscode.TreeItemCollapsibleState.None);
    item.id = `session:${s.id}`;
    item.description = sessionDescription(s, now);
    const tooltip = new vscode.MarkdownString(sessionTooltip(s, now));
    tooltip.supportThemeIcons = false;
    item.tooltip = tooltip;
    const icon = statusIcon(s.status);
    item.iconPath = new vscode.ThemeIcon(icon.id, icon.color ? new vscode.ThemeColor(icon.color) : undefined);
    item.contextValue = `session:${s.status}`;
    return item;
  }

  getChildren(node?: Node): Node[] {
    if (!node) return this.groups.map((group) => ({ kind: 'project', group }));
    if (node.kind === 'project') return node.group.sessions.map((session) => ({ kind: 'session', session }));
    return [];
  }

  /** Clear the tree so the view shows its welcome content. */
  clear(): void {
    this.sessions = [];
    this.groups = [];
    this.changed.fire(undefined);
  }

  dispose(): void {
    this.changed.dispose();
  }
}
