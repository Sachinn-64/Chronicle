import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { ChronicleError, listSessions, printResumeCommand, runChronicle } from '../cli';

// A stand-in `chronicle` binary: behaviour is chosen by FAKE_MODE.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chronicle-ext-test-'));
const fake = path.join(dir, 'chronicle');
fs.writeFileSync(
  fake,
  `#!${process.execPath}
const args = process.argv.slice(2);
const mode = process.env.FAKE_MODE;
if (mode === 'uninit') {
  process.stderr.write("error: Chronicle is not initialised (no database in /x). Run 'chronicle init' first.\\n");
  process.exit(1);
}
if (mode === 'slow') setTimeout(() => {}, 10000);
else if (args[0] === 'list') console.log(JSON.stringify([{ id: 'abc', workingDirectory: '/w', status: 'paused', noColor: process.env.NO_COLOR, cwd: process.cwd() }]));
else if (args[0] === 'resume') console.log('cd /w && claude --resume n' + (args.includes('--fork') ? ' --fork-session' : ''));
`,
  { mode: 0o755 },
);
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('lists sessions through the binary', async () => {
  delete process.env.FAKE_MODE;
  const sessions = await listSessions({ binary: fake });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].id, 'abc');
  const raw = JSON.parse(await runChronicle(['list', '--json'], { binary: fake }));
  assert.equal(raw[0].noColor, '1');
  assert.equal(fs.realpathSync(raw[0].cwd), fs.realpathSync(os.homedir()));
});

test('prints the resume command', async () => {
  delete process.env.FAKE_MODE;
  assert.equal(await printResumeCommand('abc', true, { binary: fake }), 'cd /w && claude --resume n --fork-session');
});

test('reports a missing binary', async () => {
  await assert.rejects(listSessions({ binary: path.join(dir, 'nope') }), (e: unknown) => {
    assert.ok(e instanceof ChronicleError);
    assert.equal(e.kind, 'missing');
    return true;
  });
});

test('reports an uninitialised Chronicle', async () => {
  process.env.FAKE_MODE = 'uninit';
  try {
    await assert.rejects(listSessions({ binary: fake }), (e: unknown) => {
      assert.ok(e instanceof ChronicleError);
      assert.equal(e.kind, 'notInitialised');
      assert.match(e.message, /^Chronicle is not initialised/);
      return true;
    });
  } finally {
    delete process.env.FAKE_MODE;
  }
});

test('times out', async () => {
  process.env.FAKE_MODE = 'slow';
  try {
    await assert.rejects(listSessions({ binary: fake, timeoutMs: 300 }), (e: unknown) => {
      assert.ok(e instanceof ChronicleError);
      assert.equal(e.kind, 'timeout');
      return true;
    });
  } finally {
    delete process.env.FAKE_MODE;
  }
});
