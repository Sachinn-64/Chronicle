import * as fs from 'node:fs';
import * as vscode from 'vscode';
import { ChronicleError, expandHome, listSessions, printResumeCommand, showSession, type RunOptions } from './cli';
import {
  renderDetailsMarkdown,
  resumeCommandLine,
  sessionDescription,
  sessionLabel,
  shellQuote,
  shortId,
  statusBarText,
  terminalName,
  type Session,
} from './model';
import { SessionTreeProvider, type Node } from './tree';

const VIEW_ID = 'chronicle.sessions';
const DETAILS_SCHEME = 'chronicle-session';
/** Skip focus/visibility refreshes that come sooner than this after the last one. */
const MIN_AUTO_REFRESH_MS = 5_000;

type State = 'loading' | 'ok' | 'notInitialised' | 'missing' | 'error';

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('Chronicle');
  const provider = new SessionTreeProvider();
  const treeView = vscode.window.createTreeView(VIEW_ID, { treeDataProvider: provider, showCollapseAll: true });
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  statusBar.command = `${VIEW_ID}.focus`;
  statusBar.name = 'Chronicle';

  const details = new DetailsProvider();
  context.subscriptions.push(
    output,
    provider,
    treeView,
    statusBar,
    vscode.workspace.registerTextDocumentContentProvider(DETAILS_SCHEME, details),
  );

  let sessions: Session[] = [];
  let inFlight: Promise<void> | undefined;
  let lastRefresh = 0;

  const config = () => vscode.workspace.getConfiguration('chronicle');
  const runOpts = (timeoutMs = 30_000): RunOptions => ({ binary: config().get<string>('path', 'chronicle'), timeoutMs });
  const binaryForTerminal = () => shellQuote(expandHome(config().get<string>('path', 'chronicle').trim() || 'chronicle'));

  const setState = (state: State) => void vscode.commands.executeCommand('setContext', 'chronicle.state', state);
  setState('loading');

  function refresh(): Promise<void> {
    if (inFlight) return inFlight;
    lastRefresh = Date.now();
    inFlight = (async () => {
      try {
        sessions = await listSessions(runOpts());
        provider.setSessions(sessions);
        setState('ok');
        statusBar.text = statusBarText(sessions);
        statusBar.tooltip = 'Show Chronicle sessions';
      } catch (err) {
        sessions = [];
        provider.clear();
        const kind = err instanceof ChronicleError ? err.kind : 'other';
        const message = err instanceof Error ? err.message : String(err);
        output.appendLine(`[${new Date().toLocaleTimeString()}] list failed (${kind}): ${message}`);
        if (err instanceof ChronicleError && err.stderr) output.appendLine(err.stderr.trimEnd());
        setState(kind === 'notInitialised' ? 'notInitialised' : kind === 'missing' ? 'missing' : 'error');
        statusBar.text =
          kind === 'notInitialised' || kind === 'missing' ? '$(history) Chronicle: not set up' : '$(history) Chronicle: error';
        statusBar.tooltip = message;
      } finally {
        statusBar.show();
        inFlight = undefined;
      }
    })();
    return inFlight;
  }

  const autoRefresh = () => {
    if (Date.now() - lastRefresh >= MIN_AUTO_REFRESH_MS) void refresh();
  };

  // Periodic refresh, reconfigured when the setting changes.
  let timer: NodeJS.Timeout | undefined;
  const resetTimer = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
    const seconds = config().get<number>('refreshInterval', 30);
    if (seconds > 0) timer = setInterval(autoRefresh, Math.max(5, seconds) * 1000);
  };
  resetTimer();
  context.subscriptions.push({ dispose: () => timer && clearInterval(timer) });

  const refreshSoon = (...delays: number[]) => {
    for (const ms of delays) {
      const t = setTimeout(() => void refresh(), ms);
      context.subscriptions.push({ dispose: () => clearTimeout(t) });
    }
  };

  /** Session from a tree node, or ask for one when run from the command palette. */
  async function sessionFrom(node: Node | undefined): Promise<Session | undefined> {
    if (node?.kind === 'session') return node.session;
    if (!sessions.length) await refresh();
    if (!sessions.length) {
      void vscode.window.showInformationMessage('Chronicle has no sessions to choose from.');
      return undefined;
    }
    const now = Date.now();
    const sorted = [...sessions].sort((a, b) => (b.lastActivity ?? 0) - (a.lastActivity ?? 0));
    const pick = await vscode.window.showQuickPick(
      sorted.map((s) => ({
        label: sessionLabel(s),
        description: `${shortId(s.id)} · ${sessionDescription(s, now)} · ${s.status}`,
        detail: s.project?.name ?? s.workingDirectory,
        session: s,
      })),
      { placeHolder: 'Select a Chronicle session', matchOnDescription: true, matchOnDetail: true },
    );
    return pick?.session;
  }

  function openTerminal(name: string, cwd: string | undefined, text: string, execute = true): vscode.Terminal {
    const terminal = vscode.window.createTerminal({
      name,
      cwd: cwd && fs.existsSync(cwd) ? cwd : undefined,
      iconPath: new vscode.ThemeIcon('history'),
    });
    terminal.show();
    terminal.sendText(text, execute);
    return terminal;
  }

  async function resume(node: Node | undefined, fork: boolean): Promise<void> {
    const s = await sessionFrom(node);
    if (!s) return;
    if (!fork && s.status === 'active') {
      const where = s.terminalId ? `terminal ${s.terminalId}` : 'another terminal';
      const pid = s.processId != null ? ` (pid ${s.processId})` : '';
      const choice = await vscode.window.showWarningMessage(
        `"${sessionLabel(s)}" is already running in ${where}${pid}. Two processes writing to one conversation is unsafe. ` +
          `Switch to that terminal, or fork a copy of the conversation.`,
        'Fork Session',
      );
      if (choice !== 'Fork Session') return;
      fork = true;
    }
    openTerminal(terminalName(s, fork), s.workingDirectory, resumeCommandLine(binaryForTerminal(), s.id, fork));
    refreshSoon(4_000);
  }

  async function copyResumeCommand(node: Node | undefined): Promise<void> {
    const s = await sessionFrom(node);
    if (!s) return;
    let fork = false;
    if (s.status === 'active') {
      const choice = await vscode.window.showWarningMessage(
        `"${sessionLabel(s)}" is already running, so it cannot be resumed a second time. Copy a command that forks it instead?`,
        'Copy Fork Command',
      );
      if (choice !== 'Copy Fork Command') return;
      fork = true;
    }
    try {
      const cmd = await printResumeCommand(s.id, fork, runOpts());
      await vscode.env.clipboard.writeText(cmd);
      void vscode.window.showInformationMessage(`Copied: ${cmd}`);
    } catch (err) {
      showError('Could not get the resume command', err);
    }
  }

  async function showDetails(node: Node | undefined): Promise<void> {
    const s = await sessionFrom(node);
    if (!s) return;
    try {
      const d = await vscode.window.withProgress(
        { location: { viewId: VIEW_ID }, title: 'Loading session' },
        () => showSession(s.id, runOpts()),
      );
      const uri = details.set(d.session.id, sessionLabel(d.session), renderDetailsMarkdown(d));
      try {
        await vscode.commands.executeCommand('markdown.showPreview', uri);
      } catch {
        const doc = await vscode.workspace.openTextDocument(uri);
        await vscode.languages.setTextDocumentLanguage(doc, 'markdown');
        await vscode.window.showTextDocument(doc, { preview: true });
      }
    } catch (err) {
      showError('Could not load session details', err);
    }
  }

  function showError(prefix: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    output.appendLine(`[${new Date().toLocaleTimeString()}] ${prefix}: ${message}`);
    void vscode.window.showErrorMessage(`${prefix}: ${message}`);
  }

  function init(): void {
    const terminal = openTerminal('Chronicle: init', undefined, `${binaryForTerminal()} init`);
    const sub = vscode.window.onDidCloseTerminal((t) => {
      if (t === terminal) {
        sub.dispose();
        void refresh();
      }
    });
    context.subscriptions.push(sub);
    refreshSoon(3_000, 10_000);
  }

  function installCli(): void {
    openTerminal('Chronicle: install', undefined, 'npm install -g chronicle-dev', false);
    void vscode.window.showInformationMessage(
      'Press Enter in the terminal to install the Chronicle CLI, then run "Initialise Chronicle".',
    );
  }

  async function setWorkspaceOnly(value: boolean): Promise<void> {
    const inspected = config().inspect<boolean>('currentWorkspaceOnly');
    const target =
      inspected?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
    await config().update('currentWorkspaceOnly', value, target);
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('chronicle.refresh', () => refresh()),
    vscode.commands.registerCommand('chronicle.resume', (node?: Node) => resume(node, false)),
    vscode.commands.registerCommand('chronicle.fork', (node?: Node) => resume(node, true)),
    vscode.commands.registerCommand('chronicle.copyResumeCommand', (node?: Node) => copyResumeCommand(node)),
    vscode.commands.registerCommand('chronicle.showDetails', (node?: Node) => showDetails(node)),
    vscode.commands.registerCommand('chronicle.init', () => init()),
    vscode.commands.registerCommand('chronicle.installCli', () => installCli()),
    vscode.commands.registerCommand('chronicle.showCurrentWorkspaceOnly', () => setWorkspaceOnly(true)),
    vscode.commands.registerCommand('chronicle.showAllProjects', () => setWorkspaceOnly(false)),
    vscode.commands.registerCommand('chronicle.showOutput', () => output.show()),

    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('chronicle.currentWorkspaceOnly')) provider.rebuild();
      if (e.affectsConfiguration('chronicle.refreshInterval')) resetTimer();
      if (e.affectsConfiguration('chronicle.path')) void refresh();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => provider.rebuild()),
    vscode.window.onDidChangeWindowState((e) => {
      if (e.focused) autoRefresh();
    }),
    treeView.onDidChangeVisibility((e) => {
      if (e.visible) autoRefresh();
    }),
  );

  void refresh();
}

export function deactivate(): void {}

/** Serves read-only markdown documents for "Show Session Details". */
class DetailsProvider implements vscode.TextDocumentContentProvider {
  private readonly docs = new Map<string, string>();
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;

  set(id: string, title: string, markdown: string): vscode.Uri {
    const safeTitle = title.replace(/[\\/:*?"<>|#%]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
    const uri = vscode.Uri.from({ scheme: DETAILS_SCHEME, path: `/${shortId(id)} ${safeTitle}.md` });
    this.docs.set(uri.toString(), markdown);
    this.changed.fire(uri);
    return uri;
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.docs.get(uri.toString()) ?? '# Session details\n\nRun "Show Session Details" again to reload this page.\n';
  }
}
