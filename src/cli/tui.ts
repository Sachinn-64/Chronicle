import readline from 'node:readline';
import type { ResumeCommand } from '../adapters/types.js';
import { snapshot } from '../core/checkpoint.js';
import { Chronicle } from '../core/chronicle.js';
import type { SessionContext } from '../core/context-engine.js';
import { AGENT_NAMES } from '../core/handoff.js';
import { tildify } from '../core/paths.js';
import { openInNewWindow } from '../core/terminal.js';
import type { Session, SessionStatus } from '../core/types.js';
import { prepareHandoff } from './commands/handoff.js';
import { prepareResume, runInTerminal } from './commands/resume.js';
import { c, relativeTime, shortId, statusBadge, truncate, visibleLength } from './format.js';
import { wrapText } from './ui.js';

type View = 'all' | 'running' | 'crashed' | 'here';
const VIEWS: View[] = ['all', 'running', 'crashed', 'here'];
const VIEW_LABEL: Record<View, string> = { all: 'All', running: 'Running', crashed: 'Crashed', here: 'This project' };
const ICON: Record<SessionStatus, (s: string) => string> = {
  active: () => c.green('●'),
  paused: () => c.gray('○'),
  interrupted: () => c.red('!'),
  recoverable: () => c.yellow('↺'),
  completed: () => c.blue('✓'),
  unknown: () => c.dim('?'),
};

interface State {
  sessions: Session[];
  projects: Map<string, string>;
  view: View;
  filter: string;
  filtering: boolean;
  index: number;
  scroll: number;
  message: string | null;
  contexts: Map<string, SessionContext | null>;
  help: boolean;
}

/** What to run after the dashboard closes (resume and handoff need the whole terminal). */
type Exit = { run: ResumeCommand } | null;

/**
 * Full-screen dashboard: browse sessions, see where each one stopped, and
 * resume, fork, hand off, checkpoint or close them with one key.
 */
export async function dashboard(): Promise<number> {
  const chronicle = Chronicle.open();
  const out = process.stdout;
  const st: State = {
    sessions: [],
    projects: new Map(),
    view: 'all',
    filter: '',
    filtering: false,
    index: 0,
    scroll: 0,
    message: null,
    contexts: new Map(),
    help: false,
  };
  const here = chronicle.projectFor(process.cwd()).id;

  const reload = async () => {
    await chronicle.manager.syncAll();
    st.sessions = chronicle.sessions.list();
    st.projects = new Map(chronicle.projects.list().map((p) => [p.id, p.name]));
  };
  await reload();
  if (st.sessions.some((s) => s.status === 'interrupted' || s.status === 'recoverable')) st.view = 'crashed';

  const visible = (): Session[] => {
    let list = st.sessions;
    if (st.view === 'running') list = list.filter((s) => s.status === 'active');
    else if (st.view === 'crashed') list = list.filter((s) => s.status === 'interrupted' || s.status === 'recoverable');
    else if (st.view === 'here') list = list.filter((s) => s.projectId === here);
    if (st.filter) {
      const f = st.filter.toLowerCase();
      list = list.filter(
        (s) =>
          s.title?.toLowerCase().includes(f) ||
          s.id.startsWith(f) ||
          st.projects.get(s.projectId ?? '')?.toLowerCase().includes(f) ||
          s.gitBranch?.toLowerCase().includes(f),
      );
    }
    return list;
  };
  const selected = () => visible()[st.index] ?? null;

  // Load context for the selected session in the background, then redraw.
  let loading: string | null = null;
  const loadContext = (s: Session | null) => {
    if (!s || st.contexts.has(s.id) || loading === s.id) return;
    const cached = chronicle.context.cached(s);
    if (cached) st.contexts.set(s.id, cached);
    loading = s.id;
    void chronicle.context
      .get(s)
      .catch(() => null)
      .then((ctx) => {
        st.contexts.set(s.id, ctx);
        if (loading === s.id) loading = null;
        render();
      });
  };

  const render = () => {
    const W = out.columns || 100;
    const H = out.rows || 30;
    const list = visible();
    st.index = Math.max(0, Math.min(st.index, list.length - 1));
    const lines: string[] = [];

    // Header
    const count = (pred: (s: Session) => boolean) => st.sessions.filter(pred).length;
    const active = count((s) => s.status === 'active');
    const crashed = count((s) => s.status === 'interrupted' || s.status === 'recoverable');
    const tabs = VIEWS.map((v) => (v === st.view ? c.bold(c.cyan(` ${VIEW_LABEL[v]} `)) : c.dim(` ${VIEW_LABEL[v]} `))).join('');
    lines.push(
      `${c.bold(' Chronicle')}  ${c.green('●')} ${active} running  ${crashed ? c.red('!') : c.dim('!')} ${crashed} crashed  ${c.dim('○')} ${st.sessions.length} total   ${tabs}`,
    );
    lines.push(c.dim('─'.repeat(W)));

    // Layout: list on top, details below; side by side when wide.
    const wide = W >= 150;
    const listWidth = wide ? Math.floor(W * 0.5) : W;
    const bodyHeight = H - 4;
    const listHeight = wide ? bodyHeight : Math.max(5, Math.floor(bodyHeight * 0.45));
    if (st.index < st.scroll) st.scroll = st.index;
    if (st.index >= st.scroll + listHeight) st.scroll = st.index - listHeight + 1;

    const rows: string[] = [];
    if (!list.length) rows.push(c.dim(st.filter ? `  No sessions match "${st.filter}".` : `  No ${VIEW_LABEL[st.view].toLowerCase()} sessions.`));
    for (let i = st.scroll; i < Math.min(list.length, st.scroll + listHeight); i++) {
      const s = list[i]!;
      const proj = st.projects.get(s.projectId ?? '') ?? '';
      const agent = s.agent === 'codex' ? c.cyan('Codex ') : c.magenta('Claude');
      const right = c.dim(` ${truncate(proj, 14).padEnd(14)} ${relativeTime(s.lastActivity).padStart(9)}`);
      const titleW = Math.max(10, listWidth - 34);
      const title = s.title ? truncate(s.title, titleW) : c.dim('(untitled)');
      let row = ` ${ICON[s.status]('')} ${c.dim(shortId(s.id))} ${agent} ${title}`;
      row = row + ' '.repeat(Math.max(1, listWidth - visibleLength(row) - visibleLength(right))) + right;
      rows.push(i === st.index ? `\u001b[7m${stripAnsi(row).padEnd(listWidth).slice(0, listWidth)}\u001b[27m` : row);
    }
    while (rows.length < listHeight) rows.push('');

    const detail = details(selected(), wide ? W - listWidth - 3 : W - 2, wide ? bodyHeight : bodyHeight - listHeight - 1);
    if (wide) {
      for (let i = 0; i < bodyHeight; i++) {
        const left = rows[i] ?? '';
        lines.push(left + ' '.repeat(Math.max(0, listWidth - visibleLength(left))) + c.dim(' │ ') + (detail[i] ?? ''));
      }
    } else {
      lines.push(...rows);
      lines.push(c.dim('─'.repeat(W)));
      lines.push(...detail.slice(0, bodyHeight - listHeight - 1));
    }
    while (lines.length < H - 2) lines.push('');

    // Footer
    lines.push(c.dim('─'.repeat(W)));
    if (st.filtering) lines.push(` ${c.cyan('/')} ${st.filter}${c.dim('▏  enter to keep · esc to clear')}`);
    else if (st.message) lines.push(` ${st.message}`);
    else
      lines.push(
        c.dim(' ↑↓ move  ⏎ resume  w new window  f fork  h handoff  s save  d done  / filter  tab view  r refresh  ? help  q quit'),
      );

    const frame = (st.help ? helpScreen(W, H) : lines.slice(0, H)).map((l) => truncateAnsi(l, W)).join('\u001b[K\n') + '\u001b[K';
    out.write('\u001b[H' + frame + '\u001b[J');
    loadContext(selected());
  };

  const details = (s: Session | null, width: number, height: number): string[] => {
    if (!s) return [];
    const d: string[] = [];
    const proj = st.projects.get(s.projectId ?? '');
    d.push(c.bold(truncate(s.title ?? '(untitled)', width)));
    d.push(`${statusBadge(s.status, s.activity)}  ${c.dim(AGENT_NAMES[s.agent])}  ${c.dim(proj ?? '')}${s.gitBranch ? c.dim(' @ ' + s.gitBranch) : ''}`);
    d.push(c.dim(truncate(tildify(s.workingDirectory), width)));
    const ctx = st.contexts.get(s.id);
    if (ctx === undefined) d.push('', c.dim('Reading transcript…'));
    else if (ctx === null) d.push('', c.dim('No transcript available.'));
    else {
      const block = (label: string, text: string, max: number) => {
        d.push('', c.cyan(label));
        const w = wrapText(text.replace(/\s+/g, ' '), width - 2);
        d.push(...w.slice(0, max).map((l) => ' ' + l));
        if (w.length > max) d.push(c.dim(' …'));
      };
      if (ctx.objective) block('Started with', ctx.objective, 3);
      const last = ctx.recentPrompts.at(-1);
      if (last && ctx.counts.prompts > 1) block(`Last prompt · ${relativeTime(last.at)}`, last.text, 3);
      if (ctx.lastReply) block(`Where it stopped · ${relativeTime(ctx.lastReply.at)}`, ctx.lastReply.text, 5);
      const open = ctx.todos.filter((t) => t.status !== 'completed');
      if (open.length) {
        d.push('', c.cyan(`Open to-dos · ${open.length}/${ctx.todos.length}`));
        for (const t of open.slice(0, 5)) d.push(` ${t.status === 'in_progress' ? c.yellow('▸') : c.dim('○')} ${truncate(t.content, width - 4)}`);
      }
      if (ctx.filesChanged.length) {
        d.push('', c.cyan(`Files changed · ${ctx.filesChanged.length}`));
        d.push(' ' + truncate(ctx.filesChanged.slice(0, 6).join(', '), width - 2));
      }
    }
    return d.slice(0, height);
  };

  // Terminal setup
  out.write('\u001b[?1049h\u001b[?25l');
  readline.emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  const onResize = () => render();
  out.on('resize', onResize);
  const timer = setInterval(() => {
    if (st.filtering) return;
    void reload().then(render).catch(() => {});
  }, 5000);

  const flash = (msg: string) => {
    st.message = msg;
    render();
    setTimeout(() => {
      if (st.message === msg) {
        st.message = null;
        render();
      }
    }, 3500);
  };

  const exit = await new Promise<Exit>((resolve) => {
    const done = (e: Exit) => {
      process.stdin.off('keypress', onKey);
      resolve(e);
    };
    const onKey = async (str: string | undefined, key: { name?: string; ctrl?: boolean; shift?: boolean }) => {
      try {
        if (key.ctrl && key.name === 'c') return done(null);
        if (st.help) {
          st.help = false;
          return render();
        }
        if (st.filtering) {
          if (key.name === 'escape') {
            st.filter = '';
            st.filtering = false;
          } else if (key.name === 'return') st.filtering = false;
          else if (key.name === 'backspace') st.filter = st.filter.slice(0, -1);
          else if (str && visibleLength(str) === 1 && !key.ctrl) st.filter += str;
          st.index = 0;
          return render();
        }
        const list = visible();
        const s = list[st.index];
        switch (key.name === 'tab' ? 'tab' : str) {
          case 'q':
            return done(null);
          case '?':
            st.help = true;
            return render();
          case '/':
            st.filtering = true;
            return render();
          case 'tab':
            st.view = VIEWS[(VIEWS.indexOf(st.view) + (key.shift ? VIEWS.length - 1 : 1)) % VIEWS.length]!;
            st.index = 0;
            st.scroll = 0;
            return render();
          case 'r':
            await reload();
            return flash(c.green('Refreshed.'));
          case 'k':
            st.index = Math.max(0, st.index - 1);
            return render();
          case 'j':
            st.index = Math.min(list.length - 1, st.index + 1);
            return render();
        }
        if (key.name === 'up') st.index = Math.max(0, st.index - 1);
        else if (key.name === 'down') st.index = Math.min(list.length - 1, st.index + 1);
        else if (key.name === 'pageup') st.index = Math.max(0, st.index - 10);
        else if (key.name === 'pagedown') st.index = Math.min(list.length - 1, st.index + 10);
        else if (key.name === 'home') st.index = 0;
        else if (key.name === 'end') st.index = list.length - 1;
        else if (s && (key.name === 'return' || str === 'f')) {
          const cmd = await prepareResume(chronicle, s, { fork: str === 'f', quiet: true });
          chronicle.events.record(s.id, 'resumed', { from: s.status, fork: str === 'f', by: 'dashboard' });
          return done({ run: cmd });
        } else if (s && str === 'w') {
          const cmd = await prepareResume(chronicle, s, { fork: s.status === 'active', quiet: true });
          const app = openInNewWindow(cmd, chronicle.config.get('terminal.app'));
          chronicle.events.record(s.id, 'resumed', { from: s.status, fork: s.status === 'active', newWindow: true, by: 'dashboard' });
          await reload();
          return flash(c.green(`Opened ${shortId(s.id)} in a new ${app} window${s.status === 'active' ? ' (as a fork; it was running)' : ''}.`));
        } else if (s && str === 'h') {
          const to = s.agent === 'codex' ? 'claude-code' : 'codex';
          const r = await prepareHandoff(chronicle, s, to, null);
          return done({ run: r.command });
        } else if (s && str === 's') {
          const ctx = await chronicle.context.get(s).catch(() => null);
          chronicle.checkpoints.add(s.id, 'manual', snapshot(s, ctx, 'saved from the dashboard'));
          chronicle.events.record(s.id, 'checkpoint', { by: 'dashboard' });
          return flash(c.green(`Checkpoint saved for ${shortId(s.id)}.`));
        } else if (s && str === 'd') {
          if (s.status === 'active') return flash(c.yellow('It is still running.'));
          const to = s.status === 'completed' ? 'paused' : 'completed';
          chronicle.sessions.updateRuntime(s.id, { status: to, processId: null, terminalId: s.terminalId, activity: null, endedAt: s.endedAt });
          chronicle.events.record(s.id, 'status_changed', { from: s.status, to, by: 'user' });
          await reload();
          return flash(`${statusBadge(to)} ${shortId(s.id)}`);
        }
        render();
      } catch (err) {
        flash(c.red((err as Error).message));
      }
    };
    process.stdin.on('keypress', (str, key) => void onKey(str, key));
    render();
  });

  // Restore the terminal before anything else prints.
  clearInterval(timer);
  out.off('resize', onResize);
  process.stdin.setRawMode(false);
  process.stdin.pause();
  out.write('\u001b[?25h\u001b[?1049l');
  chronicle.close();
  if (exit?.run) return runInTerminal(exit.run);
  return 0;
}

function helpScreen(W: number, H: number): string[] {
  const rows = [
    '',
    c.bold('  Chronicle dashboard'),
    '',
    `  ${c.cyan('↑ ↓  j k')}     move              ${c.cyan('tab')}        switch view (all, running, crashed, this project)`,
    `  ${c.cyan('enter')}        resume here       ${c.cyan('/')}          filter by title, project, branch or id`,
    `  ${c.cyan('w')}            resume in a new terminal window`,
    `  ${c.cyan('f')}            fork (branch the conversation; the original stays as it was)`,
    `  ${c.cyan('h')}            hand off to the other agent (Claude ⇄ Codex) with its context`,
    `  ${c.cyan('s')}            save a checkpoint (context + repository state)`,
    `  ${c.cyan('d')}            mark done / reopen`,
    `  ${c.cyan('r')}            refresh now (it also refreshes every 5 seconds)`,
    `  ${c.cyan('q')}            quit`,
    '',
    c.dim('  Press any key to go back.'),
  ];
  while (rows.length < H) rows.push('');
  return rows.map((r) => truncateAnsi(r, W));
}

const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, '');

/** Cut a string with ANSI codes to `width` visible columns. */
function truncateAnsi(s: string, width: number): string {
  if (visibleLength(s) <= width) return s;
  let out = '';
  let seen = 0;
  for (let i = 0; i < s.length; ) {
    const m = /^\u001b\[[0-9;]*m/.exec(s.slice(i));
    if (m) {
      out += m[0];
      i += m[0].length;
      continue;
    }
    const ch = String.fromCodePoint(s.codePointAt(i)!);
    if (seen >= width - 1) break;
    out += ch;
    seen++;
    i += ch.length;
  }
  return out + '…\u001b[0m';
}
