import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  buildTree,
  classifyFailure,
  cliErrorMessage,
  isWithin,
  parseSessionDetails,
  parseSessionList,
  ParseError,
  projectDescription,
  relativeTime,
  renderDetailsMarkdown,
  resumeCommandLine,
  sessionDescription,
  sessionLabel,
  sessionTooltip,
  statusBarText,
  statusIcon,
  terminalName,
} from '../model';

const NOW = 1_800_000_000_000;
const MIN = 60_000;

const api = { id: 'p-api', name: 'api', repositoryPath: '/code/api', remoteUrl: null, createdAt: 1, updatedAt: 1 };
const web = { id: 'p-web', name: 'web', repositoryPath: '/code/web', remoteUrl: null, createdAt: 1, updatedAt: 1 };

function raw(over: Record<string, unknown>) {
  return {
    id: 'id',
    agent: 'claude-code',
    nativeSessionId: 'native',
    projectId: null,
    title: null,
    workingDirectory: '/tmp',
    gitBranch: null,
    status: 'paused',
    processId: null,
    terminalId: null,
    activity: null,
    transcriptPath: '/x.jsonl',
    messageCount: 3,
    startedAt: NOW - 100 * MIN,
    lastActivity: NOW - 10 * MIN,
    endedAt: null,
    parentSessionId: null,
    createdAt: 1,
    updatedAt: 1,
    project: null,
    ...over,
  };
}

// Mirrors the shape printed by `chronicle list --json`.
const LIST = JSON.stringify(
  [
    raw({ id: 'aaaa1111-0000', title: 'Fix rate limiter', workingDirectory: '/code/api', gitBranch: 'feat/rl', status: 'interrupted', lastActivity: NOW - 120 * MIN, projectId: 'p-api', project: api }),
    raw({ id: 'bbbb2222-0000', title: 'Add auth', workingDirectory: '/code/api/server', gitBranch: 'main', status: 'active', activity: 'busy', processId: 42, terminalId: 'ttys001', lastActivity: NOW - 1 * MIN, projectId: 'p-api', project: api }),
    raw({ id: 'cccc3333-0000', agent: 'codex', title: null, workingDirectory: '/code/web', status: 'paused', lastActivity: NOW - 30 * MIN, projectId: 'p-web', project: web }),
    raw({ id: 'dddd4444-0000', title: 'Scratch', workingDirectory: '/tmp/scratch', status: 'unknown', lastActivity: null }),
  ],
  null,
  2,
);

test('parseSessionList reads the CLI JSON', () => {
  const sessions = parseSessionList(LIST);
  assert.equal(sessions.length, 4);
  assert.equal(sessions[0].project?.name, 'api');
  assert.equal(sessions[1].activity, 'busy');
  assert.equal(sessions[2].agent, 'codex');
  assert.equal(sessions[3].project, null);
});

test('parseSessionList rejects bad output and normalises odd values', () => {
  assert.throws(() => parseSessionList('not json'), ParseError);
  assert.throws(() => parseSessionList('{}'), ParseError);
  assert.throws(() => parseSessionList('[{"id":"x"}]'), /workingDirectory/);
  const [s] = parseSessionList(JSON.stringify([{ id: 'x', workingDirectory: '/w', status: 'weird' }]));
  assert.equal(s.status, 'unknown');
  assert.equal(s.messageCount, 0);
  assert.equal(s.lastActivity, null);
});

test('buildTree groups by project, newest first', () => {
  const tree = buildTree(parseSessionList(LIST));
  assert.deepEqual(
    tree.map((g) => g.name),
    ['api', 'web', '(no project)'],
  );
  const apiGroup = tree[0];
  assert.deepEqual(
    apiGroup.sessions.map((s) => s.id),
    ['bbbb2222-0000', 'aaaa1111-0000'],
  );
  assert.equal(apiGroup.activeCount, 1);
  assert.equal(apiGroup.interruptedCount, 1);
  assert.equal(projectDescription(apiGroup), '2 sessions · 1 active · 1 interrupted');
  assert.equal(projectDescription(tree[1]), '1 session');
});

test('buildTree filters to the open workspace folders', () => {
  const sessions = parseSessionList(LIST);
  const only = (folders: string[]) =>
    buildTree(sessions, { currentWorkspaceOnly: true, workspaceFolders: folders }).map((g) => g.name);
  assert.deepEqual(only(['/code/api']), ['api']);
  // A subfolder of the repository is open.
  assert.deepEqual(only(['/code/api/server']), ['api']);
  // A prefix that is not a parent directory must not match.
  assert.deepEqual(only(['/code/ap']), []);
  assert.deepEqual(only(['/code']), ['api', 'web']);
  assert.deepEqual(only([]), []);
  // Setting off: everything.
  assert.equal(buildTree(sessions, { currentWorkspaceOnly: false, workspaceFolders: [] }).length, 3);
});

test('isWithin', () => {
  assert.ok(isWithin('/a/b', '/a'));
  assert.ok(isWithin('/a', '/a/'));
  assert.ok(!isWithin('/ab', '/a'));
  assert.ok(!isWithin('/a', '/a/b'));
});

test('labels, descriptions and icons', () => {
  const [interrupted, active, codex] = parseSessionList(LIST);
  assert.equal(sessionLabel(codex), '(untitled)');
  assert.equal(sessionDescription(interrupted, NOW), 'Claude · feat/rl · 2h ago');
  assert.equal(sessionDescription(codex, NOW), 'Codex · 30m ago');
  assert.deepEqual(statusIcon('active'), { id: 'circle-filled', color: 'charts.green' });
  assert.deepEqual(statusIcon('interrupted'), { id: 'warning', color: 'charts.red' });
  assert.equal(statusIcon('paused').id, 'circle-outline');
  assert.equal(statusIcon('completed').id, 'check');
  assert.equal(statusIcon('unknown').id, 'question');
  assert.match(sessionTooltip(active, NOW), /pid 42 on ttys001/);
  assert.match(sessionTooltip(active, NOW), /active \(busy\)/);
});

test('relativeTime matches the CLI scale', () => {
  assert.equal(relativeTime(null, NOW), '—');
  assert.equal(relativeTime(NOW - 10_000, NOW), 'just now');
  assert.equal(relativeTime(NOW - 5 * MIN, NOW), '5m ago');
  assert.equal(relativeTime(NOW - 3 * 86_400_000, NOW), '3d ago');
});

test('status bar text', () => {
  const sessions = parseSessionList(LIST);
  assert.equal(statusBarText(sessions), '$(history) Chronicle: 1 active · 1 interrupted');
  assert.equal(statusBarText([]), '$(history) Chronicle: 0 active');
});

test('resume command line and terminal name', () => {
  assert.equal(resumeCommandLine('chronicle', 'abc-123'), 'chronicle resume abc-123');
  assert.equal(resumeCommandLine('/opt/my tools/chronicle', 'abc', true), "'/opt/my tools/chronicle' resume abc --fork");
  assert.equal(terminalName({ title: 'Fix it' }), 'Chronicle: Fix it');
  assert.equal(terminalName({ title: null }, true), 'Chronicle: fork of (untitled)');
});

test('CLI error classification', () => {
  const notInit =
    "\u001b[31merror: Chronicle is not initialised (no database in /x). Run 'chronicle init' first.\u001b[39m\n";
  assert.equal(classifyFailure({ stderr: notInit }), 'notInitialised');
  assert.equal(classifyFailure({ errno: 'ENOENT' }), 'missing');
  assert.equal(classifyFailure({ killed: true }), 'timeout');
  assert.equal(classifyFailure({ stderr: 'error: boom' }), 'other');
  assert.equal(cliErrorMessage(notInit), "Chronicle is not initialised (no database in /x). Run 'chronicle init' first.");
  assert.equal(cliErrorMessage('warning: x\nerror: No session matches "q"\n'), 'No session matches "q"');
});

test('parseSessionDetails and markdown rendering', () => {
  const show = JSON.stringify({
    session: raw({ id: 'aaaa1111-0000', title: 'Fix | rate *limiter*', gitBranch: 'feat/rl', projectId: 'p-api' }),
    project: api,
    git: {
      branch: 'feat/rl',
      head: '0123456789abcdef',
      ahead: 1,
      behind: 0,
      staged: 0,
      modified: 2,
      untracked: 1,
      conflicted: 0,
      files: [{ code: '.M', path: 'src/a.ts' }],
    },
    events: [{ id: 1, sessionId: 'aaaa1111-0000', type: 'status_changed', data: { from: 'active', to: 'interrupted' }, createdAt: NOW }],
  });
  const d = parseSessionDetails(show);
  assert.equal(d.session.project?.id, 'p-api');
  assert.equal(d.git?.modified, 2);
  const md = renderDetailsMarkdown(d, NOW);
  assert.match(md, /^# Fix \\\| rate \\\*limiter\\\*/);
  assert.match(md, /1 ahead, 0 behind/);
  assert.match(md, /\.M {2}src\/a\.ts/);
  assert.match(md, /active → interrupted/);
  assert.match(md, /chronicle resume aaaa1111 --fork/);

  const noGit = renderDetailsMarkdown(parseSessionDetails(JSON.stringify({ session: raw({}), project: null, git: null, events: [] })), NOW);
  assert.match(noGit, /Not a git repository/);
  assert.match(noGit, /No events recorded/);
});
