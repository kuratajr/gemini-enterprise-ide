import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_TERMINAL_BUFFER_BYTES,
  TerminalRingBuffer,
  TerminalSessionManager,
  resolveDefaultShellForPlatform,
  stripAnsi,
  type TerminalInfo,
} from './hubTerminals.ts';
import {
  buildTmuxSendKeyInvocations,
  computeTmuxOutputDelta,
  isTmuxAvailable,
  listTmuxPanes,
  parseTmuxPaneList,
  processTmuxOutput,
  readTmuxPaneOutput,
  runInTmuxPane,
  sendTmuxInput,
  validateTmuxPaneId,
} from './tmuxObserver.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function removeTempDir(dir: string): Promise<void> {
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const isWin = process.platform === 'win32';
const nodeCmd = (args: string): string => (isWin ? `& "${process.execPath}" ${args}` : `"${process.execPath}" ${args}`);
const echoCmd = (text: string): string => (isWin ? `Write-Output "${text}"` : `printf '%s\\n' "${text}"`);

// ---------------------------------------------------------------------------
// 1. stripAnsi
// ---------------------------------------------------------------------------

test('stripAnsi strips CSI, OSC, DCS, 2-byte ESC sequences, and normalizes CR/CRLF', () => {
  const raw =
    '\x1b]0;Window Title\x07' +
    '\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\' +
    '\x1b[1;32mSUCCESS\x1b[0m\r\n' +
    '\x1b[2Kprogress 50%\rprogress 100%\r\n' +
    '\x1b(B\x1b=plain';
  const cleaned = stripAnsi(raw);
  assert.equal(cleaned, 'linkSUCCESS\nprogress 50%\nprogress 100%\nplain');
  assert.equal(stripAnsi(''), '');
});

// ---------------------------------------------------------------------------
// 2. TerminalRingBuffer: O(1)-RAM wrap, sinceOffset, lastLines, UTF-8, rawAnsi
// ---------------------------------------------------------------------------

test('TerminalRingBuffer enforces O(1) maxBytes cap, tracks monotonic offsets, and handles UTF-8 & lastLines', () => {
  assert.equal(DEFAULT_TERMINAL_BUFFER_BYTES, 131_072);
  const rb = new TerminalRingBuffer(256);

  assert.equal(rb.getOffset(), 0);
  assert.equal(rb.getBufferedBytes(), 0);

  const off1 = rb.append('\x1b[31mline1-red\x1b[0m\nline2\n');
  assert.equal(rb.getOffset(), off1);

  // rawAnsi=false strips ANSI, rawAnsi=true preserves it
  const stripped = rb.read({ rawAnsi: false });
  assert.equal(stripped.text, 'line1-red\nline2\n');
  assert.equal(stripped.startOffset, 0);
  assert.equal(stripped.nextOffset, off1);
  assert.equal(stripped.truncated, false);

  const raw = rb.read({ rawAnsi: true });
  assert.ok(raw.text.includes('\x1b[31m'));

  // lastLines slices trailing logical lines cleanly
  const last1 = rb.read({ lastLines: 1 });
  assert.equal(last1.text, 'line2\n');
  assert.equal(last1.truncated, true);

  // Append > 10x buffer size with multi-byte UTF-8 characters to force wrap
  const line = 'tiếng Việt số 0123456789\n';
  for (let i = 0; i < 40; i++) {
    rb.append(line);
  }
  assert.equal(rb.getBufferedBytes(), 256);
  const total = rb.getOffset();
  assert.ok(total > 1000);

  // Stale sinceOffset < ringStart marks truncated=true and never emits U+FFFD
  const fromZero = rb.read({ sinceOffset: 0 });
  assert.equal(fromZero.truncated, true);
  assert.ok(!fromZero.text.includes('\uFFFD'), 'Wrapped UTF-8 boundary produced U+FFFD');
  assert.equal(fromZero.nextOffset, total);

  // Recent sinceOffset within ring window is NOT truncated
  const recentStart = total - 60;
  const recent = rb.read({ sinceOffset: recentStart });
  assert.equal(recent.truncated, false);
  assert.equal(recent.startOffset, recentStart);
  assert.equal(recent.nextOffset, total);

  // Offset at head returns empty without truncation
  const atHead = rb.read({ sinceOffset: total });
  assert.deepEqual(atHead, { text: '', startOffset: total, nextOffset: total, truncated: false });
});

// ---------------------------------------------------------------------------
// 3. PowerShell persistent session, exit codes, Vietnamese UTF-8, mirror hooks
// ---------------------------------------------------------------------------

test('TerminalSessionManager opens PowerShell, preserves cd & vars across run(), reports exact exit codes & UTF-8', async t => {
  const ws = makeTempDir('hub-term-ps-');
  const sub = path.join(ws, 'sub-dir');
  fs.mkdirSync(sub);

  const events: { opened: TerminalInfo[]; chunks: string[]; exited: Array<{ id: string; code: number | null }> } = {
    opened: [],
    chunks: [],
    exited: [],
  };

  const mgr = new TerminalSessionManager({
    onTerminalOpen: info => events.opened.push(info),
    onTerminalOutput: (_id, chunk) => events.chunks.push(chunk),
    onTerminalExit: (id, code) => events.exited.push({ id, code }),
  });
  t.after(async () => {
    await mgr.disposeAll();
    await removeTempDir(ws);
  });

  const info = mgr.open({ name: 'PS Test', cwd: ws, shell: 'auto' });
  assert.equal(info.kind, 'managed');
  assert.equal(info.shell, process.platform === 'win32' ? 'powershell' : info.shell);
  assert.equal(info.status, 'running');
  assert.ok(info.pid && info.pid > 0);
  assert.equal(events.opened.length, 1);

  // 1) Set variable + cd into sub-dir + print Vietnamese UTF-8
  const r1 = await mgr.run(
    info.id,
    isWin
      ? `Set-Location "sub-dir"; $env:HUB_PERSIST = "OK42"; Write-Output "Xin chào Việt Nam"`
      : `cd "sub-dir" && export HUB_PERSIST="OK42" && printf '%s\\n' "Xin chào Việt Nam"`,
  );
  assert.equal(r1.completed, true);
  assert.equal(r1.exitCode, 0);
  assert.ok(r1.output.includes('Xin chào Việt Nam'), `Got output: ${JSON.stringify(r1.output)}`);
  assert.ok(!r1.output.includes('__GE_DONE_'), 'Sentinel leaked into output');

  // 2) Verify cd + variable persisted in second run()
  const r2 = await mgr.run(
    info.id,
    isWin ? `Write-Output "$PWD|$env:HUB_PERSIST"` : `printf '%s|%s\\n' "$PWD" "$HUB_PERSIST"`,
  );
  assert.equal(r2.completed, true);
  assert.equal(r2.exitCode, 0);
  assert.ok(r2.output.toLowerCase().includes('sub-dir'), `Expected sub-dir in ${r2.output}`);
  assert.ok(r2.output.includes('OK42'), `Expected OK42 in ${r2.output}`);

  // 3) Verify non-zero native command exit code
  const r3 = await mgr.run(info.id, nodeCmd(`-e "process.exit(23)"`));
  assert.equal(r3.completed, true);
  assert.equal(r3.exitCode, 23);

  // 4) Subsequent pure shell builtin resets exit code cleanly (returns 0, not stale 23)
  const r4 = await mgr.run(info.id, echoCmd('clean-zero'));
  assert.equal(r4.completed, true);
  assert.equal(r4.exitCode, 0);
  assert.ok(r4.output.includes('clean-zero'));

  // 5) Info updated cwd & recentCommands
  const latest = mgr.get(info.id);
  assert.ok(latest);
  assert.equal(path.basename(latest.cwd), 'sub-dir');
  assert.equal(latest.recentCommands?.length, 4);
  assert.ok(events.chunks.length > 0);

  // 6) Close kills process & fires exit event cleanly
  const pid = info.pid!;
  const closed = await mgr.close(info.id);
  assert.deepEqual(closed, { ok: true, terminalId: info.id, closed: true });
  assert.equal(isPidAlive(pid), false);
  assert.equal(mgr.get(info.id)?.status, 'exited');
  assert.equal(events.exited.length, 1);

  // Idempotent second close
  const closed2 = await mgr.close(info.id);
  assert.deepEqual(closed2, { ok: true, terminalId: info.id, closed: false });
});

// ---------------------------------------------------------------------------
// 4. Windows cmd.exe terminal support
// ---------------------------------------------------------------------------

test(
  'TerminalSessionManager opens cmd.exe on Windows, preserves cd/vars, and reports exact ERRORLEVEL',
  { skip: process.platform !== 'win32' },
  async t => {
    const ws = makeTempDir('hub-term-cmd-');
    const sub = path.join(ws, 'nested');
    fs.mkdirSync(sub);

    const mgr = new TerminalSessionManager();
    t.after(async () => {
      await mgr.disposeAll();
      fs.rmSync(ws, { recursive: true, force: true });
    });

    const info = mgr.open({ name: 'CMD Test', cwd: ws, shell: 'cmd' });
    assert.equal(info.shell, 'cmd');

    const r1 = await mgr.run(info.id, 'cd nested & set CMD_PERSIST=YES7');
    assert.equal(r1.completed, true);
    assert.equal(r1.exitCode, 0);

    const r2 = await mgr.run(info.id, 'echo %CMD_PERSIST% & cd');
    assert.equal(r2.completed, true);
    assert.equal(r2.exitCode, 0);
    assert.ok(r2.output.includes('YES7'), `Expected YES7 in ${JSON.stringify(r2.output)}`);
    assert.ok(r2.output.toLowerCase().includes('nested'), `Expected nested in ${JSON.stringify(r2.output)}`);

    const r3 = await mgr.run(info.id, `"${process.execPath}" -e "process.exit(9)"`);
    assert.equal(r3.completed, true);
    assert.equal(r3.exitCode, 9);
  },
);

// ---------------------------------------------------------------------------
// 5. waitForPattern early return + sinceOffset incremental readOutput
// ---------------------------------------------------------------------------

test('run() returns early on waitForPattern and readOutput() reads incremental sinceOffset slices', async t => {
  const ws = makeTempDir('hub-term-pat-');
  const script = path.join(ws, 'slow.mjs');
  fs.writeFileSync(
    script,
    [
      'console.log("BOOTING");',
      'setTimeout(() => console.log("SERVER_READY port=4000"), 150);',
      'setTimeout(() => { console.log("FINISHED_ALL"); process.exit(0); }, 700);',
    ].join('\n'),
    'utf8',
  );

  const mgr = new TerminalSessionManager();
  t.after(async () => {
    await mgr.disposeAll();
    await removeTempDir(ws);
  });

  const info = mgr.open({ cwd: ws });
  const t0 = Date.now();
  const r = await mgr.run(info.id, nodeCmd(`"${script}"`), {
    waitMs: 10_000,
    waitForPattern: 'SERVER_READY\\s+port=\\d+',
  });
  const elapsed = Date.now() - t0;

  assert.equal(r.matchedPattern, true);
  assert.ok(r.output.includes('SERVER_READY port=4000'));
  assert.ok(elapsed < 4000, `Expected early wake on pattern, took ${elapsed}ms`);

  // Wait for final output using incremental sinceOffset + waitForPattern
  const tail = await mgr.readOutput(info.id, {
    sinceOffset: r.nextOffset,
    waitMs: 5000,
    waitForPattern: 'FINISHED_ALL',
  });
  assert.equal(tail.matchedPattern, true);
  assert.ok(tail.output.includes('FINISHED_ALL'));
  assert.ok(!tail.output.includes('BOOTING'), 'Incremental read repeated earlier bytes');
});

// ---------------------------------------------------------------------------
// 6. Interactive sendInput feeding a reading Node script
// ---------------------------------------------------------------------------

test('sendInput() delivers interactive text lines into a running stdin-reading Node process', async t => {
  const ws = makeTempDir('hub-term-stdin-');
  const script = path.join(ws, 'echo-stdin.mjs');
  fs.writeFileSync(
    script,
    [
      'process.stdout.write("ENTER_NAME:\\n");',
      'process.stdin.setEncoding("utf8");',
      'let buf = "";',
      'process.stdin.on("data", chunk => {',
      '  buf += chunk;',
      '  if (buf.includes("\\n")) {',
      '    console.log("HELLO:" + buf.trim());',
      '    process.exit(0);',
      '  }',
      '});',
    ].join('\n'),
    'utf8',
  );

  const mgr = new TerminalSessionManager();
  t.after(async () => {
    await mgr.disposeAll();
    await removeTempDir(ws);
  });

  const info = mgr.open({ cwd: ws });
  const first = await mgr.run(info.id, nodeCmd(`"${script}"`), {
    waitMs: 5000,
    waitForPattern: 'ENTER_NAME:',
  });
  assert.equal(first.matchedPattern, true);
  assert.equal(first.completed, false);

  const sent = await mgr.sendInput(info.id, { text: 'AntigravityUser', waitMs: 2500 });
  assert.equal(sent.ok, true);
  assert.ok(sent.output.includes('HELLO:AntigravityUser'), `Got: ${JSON.stringify(sent.output)}`);

  // Ensure the stdin-reading command's completion sentinel has finished arriving before issuing next run()
  const deadline = Date.now() + 2000;
  while (mgr.get(info.id)?.recentCommands?.at(-1)?.endedAt === null && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 25));
  }

  // Terminal remains alive & usable for the next command
  const next = await mgr.run(info.id, `Write-Output "AFTER_STDIN"`);
  assert.equal(next.completed, true);
  assert.equal(next.exitCode, 0);
  assert.ok(next.output.includes('AFTER_STDIN'));
});

// ---------------------------------------------------------------------------
// 7. ctrl+c interrupts stuck child process without leaving orphan PIDs
// ---------------------------------------------------------------------------

test('sendInput({ signal: "ctrl+c" }) terminates stuck child process and keeps terminal usable', async t => {
  const ws = makeTempDir('hub-term-ctrlc-');
  const pidFile = path.join(ws, 'child.pid');
  const sleeper = path.join(ws, 'sleeper.mjs');
  fs.writeFileSync(
    sleeper,
    [
      'import fs from "node:fs";',
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");`,
      'console.log("SLEEPER_RUNNING");',
      'setInterval(() => {}, 1000);',
    ].join('\n'),
    'utf8',
  );

  const mgr = new TerminalSessionManager();
  t.after(async () => {
    await mgr.disposeAll();
    await removeTempDir(ws);
  });

  const info = mgr.open({ cwd: ws });
  const r = await mgr.run(info.id, nodeCmd(`"${sleeper}"`), {
    waitMs: 5000,
    waitForPattern: 'SLEEPER_RUNNING',
  });
  assert.equal(r.completed, false);
  assert.equal(r.matchedPattern, true);

  const childPid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
  assert.ok(childPid > 0 && isPidAlive(childPid));

  const intr = await mgr.sendInput(info.id, { signal: 'ctrl+c', waitMs: 1500 });
  assert.equal(intr.ok, true);
  assert.equal(intr.status, 'running');
  assert.equal(isPidAlive(childPid), false, `Child PID ${childPid} leaked after ctrl+c`);

  // Shell can immediately run subsequent commands
  const follow = await mgr.run(info.id, echoCmd('RECOVERED_OK'));
  assert.equal(follow.completed, true);
  assert.equal(follow.exitCode, 0);
  assert.ok(follow.output.includes('RECOVERED_OK'));
});

// ---------------------------------------------------------------------------
// 8. Secret redaction in terminal output & command history
// ---------------------------------------------------------------------------

test('TerminalSessionManager redacts secrets in run(), readOutput(), sendInput(), and lastCommand', async t => {
  const ws = makeTempDir('hub-term-redact-');
  let redactedHits = 0;
  const mgr = new TerminalSessionManager({
    onRedacted: n => {
      redactedHits += n;
    },
  });
  t.after(async () => {
    await mgr.disposeAll();
    await removeTempDir(ws);
  });

  const fakeAws = 'AKIA1234567890ABCDEF';
  const fakeGoogle = `AIza${'A1b2C3d4E5'.repeat(3)}12345`;
  const info = mgr.open({ cwd: ws });

  const script = path.join(ws, 'print-secrets.mjs');
  fs.writeFileSync(
    script,
    `console.log("AWS=" + ${JSON.stringify('AKIA')} + ${JSON.stringify('1234567890ABCDEF')}); console.log("G=" + ${JSON.stringify('AIza')} + ${JSON.stringify('A1b2C3d4E5'.repeat(3) + '12345')});`,
    'utf8',
  );

  const r = await mgr.run(info.id, `${nodeCmd(`"${script}"`)} # inline=${fakeAws}`);
  assert.ok(!r.output.includes(fakeAws), 'run() leaked AWS key');
  assert.ok(!r.output.includes(fakeGoogle), 'run() leaked Google key');
  assert.ok(r.output.includes('[REDACTED_SECRET]'));
  assert.ok(!r.command.includes(fakeAws), 'command leaked AWS key');
  assert.ok(!String(mgr.get(info.id)?.lastCommand).includes(fakeAws));

  const fullRead = await mgr.readOutput(info.id);
  assert.ok(!fullRead.output.includes(fakeAws));
  assert.ok(!fullRead.output.includes(fakeGoogle));
  assert.ok(redactedHits >= 2);
});

// ---------------------------------------------------------------------------
// 9. Validation, maxTerminals cap, busy guard, ReDoS guard, disposeAll zero-orphan
// ---------------------------------------------------------------------------

test('TerminalSessionManager enforces maxTerminals, cwd validation, busy guard, ReDoS protection, and clean disposeAll', async t => {
  const ws = makeTempDir('hub-term-limits-');
  const mgr = new TerminalSessionManager({ maxTerminals: 2 });
  t.after(async () => {
    await mgr.disposeAll();
    await removeTempDir(ws);
  });

  // Invalid cwd rejected
  assert.throws(
    () => mgr.open({ cwd: path.join(ws, 'does-not-exist') }),
    (err: Error & { statusCode?: number }) => err.statusCode === 400,
  );
  assert.throws(
    () => mgr.open({ cwd: `${ws}:badads` }),
    (err: Error & { statusCode?: number }) => err.statusCode === 400,
  );

  const t1 = mgr.open({ cwd: ws, name: 'One' });
  const t2 = mgr.open({ cwd: ws, name: 'Two' });
  assert.equal(mgr.list().length, 2);
  assert.equal(mgr.has(t1.id), true);

  // 3rd concurrent running terminal hits 429 limit
  assert.throws(
    () => mgr.open({ cwd: ws, name: 'Three' }),
    (err: Error & { statusCode?: number }) => err.statusCode === 429,
  );

  // ReDoS nested quantifier pattern rejected with 400
  await assert.rejects(
    mgr.run(t1.id, 'Write-Output hi', { waitForPattern: '(a+)+$' }),
    (err: Error & { statusCode?: number }) => err.statusCode === 400,
  );

  // Busy terminal rejects overlapping run() with 409
  const longRun = await mgr.run(t1.id, nodeCmd(`-e "setTimeout(()=>{}, 4000)"`), { waitMs: 150 });
  assert.equal(longRun.completed, false);
  await assert.rejects(
    mgr.run(t1.id, 'Write-Output concurrent'),
    (err: Error & { statusCode?: number }) => err.statusCode === 409,
  );

  // Close t1 frees slot so t3 can open
  await mgr.close(t1.id);
  assert.equal(isPidAlive(t1.pid!), false);
  const t3 = mgr.open({ cwd: ws, name: 'Three' });
  assert.equal(mgr.getSummary().running, 2);

  // disposeAll kills all remaining processes cleanly with zero orphans
  const pids = [t2.pid!, t3.pid!];
  await mgr.disposeAll();
  for (const pid of pids) {
    assert.equal(isPidAlive(pid), false, `Orphan terminal PID ${pid} survived disposeAll`);
  }
  assert.equal(mgr.list().length, 0);
});

// ---------------------------------------------------------------------------
// 10. Optional Git Bash / sh smoke if available
// ---------------------------------------------------------------------------

test('TerminalSessionManager supports Git Bash when installed', async t => {
  const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
  if (process.platform === 'win32' && !fs.existsSync(gitBash)) {
    t.skip('Git Bash not installed');
    return;
  }

  const ws = makeTempDir('hub-term-bash-');
  const mgr = new TerminalSessionManager();
  t.after(async () => {
    await mgr.disposeAll();
    await removeTempDir(ws);
  });

  const info = mgr.open({ cwd: ws, shell: 'bash' });
  assert.equal(info.shell, 'bash');
  const r = await mgr.run(info.id, 'FOO="Xin chào"; echo "$FOO"; (exit 17)');
  assert.equal(r.completed, true);
  assert.equal(r.exitCode, 17);
  assert.ok(r.output.includes('Xin chào'));
});

// ---------------------------------------------------------------------------
// 11. idleMs early return when stream goes quiet
// ---------------------------------------------------------------------------

test('run() returns early when idleMs elapses after output settles', async t => {
  const ws = makeTempDir('hub-term-idle-');
  const script = path.join(ws, 'quiet-after-burst.mjs');
  fs.writeFileSync(
    script,
    'console.log("BURST_LINE"); setTimeout(() => process.exit(0), 6000);',
    'utf8',
  );

  const mgr = new TerminalSessionManager();
  t.after(async () => {
    await mgr.disposeAll();
    await removeTempDir(ws);
  });

  const info = mgr.open({ cwd: ws });
  // Warm up shell cold-start before measuring idleMs early return
  await mgr.run(info.id, echoCmd('WARMUP'), { waitMs: 5000 });
  const t0 = Date.now();
  const r = await mgr.run(info.id, nodeCmd(`"${script}"`), {
    waitMs: 10_000,
    idleMs: 250,
  });
  const elapsed = Date.now() - t0;

  assert.equal(r.completed, false);
  assert.ok(r.output.includes('BURST_LINE'));
  assert.ok(elapsed < 4500, `Expected idleMs early return (<4.5s), took ${elapsed}ms`);
});

// ---------------------------------------------------------------------------
// 12. Mirror callbacks (writeToStdin / closeTerminal) & enter/escape signals
// ---------------------------------------------------------------------------

test('onTerminalOpen mirror callbacks writeToStdin and closeTerminal drive session & sendInput supports enter/escape', async t => {
  const ws = makeTempDir('hub-term-mirror-');
  const mirror: { write: ((data: string) => void) | null; close: (() => Promise<void>) | null } = {
    write: null,
    close: null,
  };

  const mgr = new TerminalSessionManager({
    onTerminalOpen: (_info, writeToStdin, closeTerminal) => {
      mirror.write = writeToStdin;
      mirror.close = closeTerminal;
    },
  });
  t.after(async () => {
    await mgr.disposeAll();
    await removeTempDir(ws);
  });

  const info = mgr.open({ cwd: ws, name: 'Mirror' });
  assert.ok(mirror.write && mirror.close);

  // Mirror typing executes in the live session
  const before = mgr.get(info.id)!.nextOffset;
  mirror.write(`${echoCmd('FROM_MIRROR')}\r`);
  const readBack = await mgr.readOutput(info.id, {
    sinceOffset: before,
    waitMs: 4000,
    waitForPattern: 'FROM_MIRROR',
  });
  assert.equal(readBack.matchedPattern, true);
  assert.ok(readBack.output.includes('FROM_MIRROR'));

  // enter & escape signals validate & send cleanly
  const esc = await mgr.sendInput(info.id, { text: echoCmd('ESC_OK'), signal: 'enter', waitMs: 400 });
  assert.equal(esc.sent.includes('enter'), true);
  const escOnly = await mgr.sendInput(info.id, { signal: 'escape', waitMs: 50 });
  assert.equal(escOnly.sent, 'escape');

  await mirror.close();
  assert.equal(mgr.get(info.id)?.status, 'exited');
});

// ---------------------------------------------------------------------------
// 13. readOutput lastLines, rawAnsi preservation, and getSummary()
// ---------------------------------------------------------------------------

test('readOutput respects lastLines + rawAnsi and getSummary() summarizes managed terminals', async t => {
  const ws = makeTempDir('hub-term-sum-');
  const mgr = new TerminalSessionManager();
  t.after(async () => {
    await mgr.disposeAll();
    await removeTempDir(ws);
  });

  const info = mgr.open({ cwd: ws, name: 'SummaryTerm' });
  const ansiScript = path.join(ws, 'ansi.mjs');
  fs.writeFileSync(
    ansiScript,
    'console.log("\\x1b[32mLINE_ONE\\x1b[0m"); console.log("\\x1b[33mLINE_TWO\\x1b[0m"); console.log("\\x1b[36mLINE_THREE\\x1b[0m");',
    'utf8',
  );
  const r = await mgr.run(info.id, nodeCmd(`"${ansiScript}"`));
  assert.equal(r.completed, true);
  assert.equal(r.exitCode, 0);

  const strippedLast2 = await mgr.readOutput(info.id, { lastLines: 2, rawAnsi: false });
  assert.ok(!strippedLast2.output.includes('LINE_ONE'));
  assert.ok(strippedLast2.output.includes('LINE_TWO'));
  assert.ok(strippedLast2.output.includes('LINE_THREE'));
  assert.ok(!strippedLast2.output.includes('\x1b['));

  const rawLast = await mgr.readOutput(info.id, { lastLines: 1, rawAnsi: true });
  assert.ok(rawLast.output.includes('\x1b[36m'));

  const summary = mgr.getSummary();
  assert.equal(summary.managed, 1);
  assert.equal(summary.running, 1);
  assert.equal(summary.total, 1);
  assert.equal(summary.items[0].id, info.id);
  assert.equal(summary.items[0].name, 'SummaryTerm');
  assert.ok(summary.items[0].bufferedBytes > 0);
});

// ---------------------------------------------------------------------------
// 14. Cross-platform default shell resolution (win32 / darwin / linux)
// ---------------------------------------------------------------------------

test('resolveDefaultShellForPlatform selects powershell on win32, zsh/bash/sh on darwin, and env.SHELL/bash/sh on linux', () => {
  assert.equal(resolveDefaultShellForPlatform('win32'), 'powershell');
  assert.equal(resolveDefaultShellForPlatform('win32', { SHELL: '/bin/zsh' }), 'powershell');

  // macOS defaults to zsh, falling back cleanly to bash -> sh when binaries are absent
  assert.equal(resolveDefaultShellForPlatform('darwin', {}, c => c === '/bin/zsh'), 'zsh');
  assert.equal(resolveDefaultShellForPlatform('darwin', {}, c => c === 'zsh'), 'zsh');
  assert.equal(resolveDefaultShellForPlatform('darwin', {}, c => c === '/bin/bash'), 'bash');
  assert.equal(resolveDefaultShellForPlatform('darwin', {}, () => false), 'sh');
  if (process.platform === 'win32') {
    assert.equal(resolveDefaultShellForPlatform('darwin'), 'zsh');
  }

  // Linux & other POSIX: respect SHELL ending with /zsh, otherwise bash -> sh
  assert.equal(resolveDefaultShellForPlatform('linux', { SHELL: '/usr/bin/zsh' }), 'zsh');
  assert.equal(resolveDefaultShellForPlatform('linux', { SHELL: '/bin/zsh' }), 'zsh');
  assert.equal(resolveDefaultShellForPlatform('linux', { SHELL: '/bin/bash' }), 'bash');
  assert.equal(resolveDefaultShellForPlatform('linux', {}), 'bash');
  assert.equal(resolveDefaultShellForPlatform('linux', { SHELL: '/usr/bin/zsh' }, c => c === 'bash'), 'bash');
  assert.equal(resolveDefaultShellForPlatform('linux', { SHELL: '/usr/bin/zsh' }, () => false), 'sh');
  assert.equal(resolveDefaultShellForPlatform('freebsd', { SHELL: '/usr/local/bin/zsh' }), 'zsh');
});

// ---------------------------------------------------------------------------
// 15. parseTmuxPaneList: valid panes, active/dead flags, malformed & duplicate lines
// ---------------------------------------------------------------------------

test('parseTmuxPaneList parses valid panes, active & dead flags, skips malformed lines and invalid pane IDs', () => {
  const fixedNow = 1_700_000_000_000;
  const sample = [
    '%0\tdev:0.0\tnvim\t/home/alice/my project\t12345\t1\t0',
    '%1\tdev:0.1\tzsh\t/home/alice/api\t12399\t0\t0',
    '%2\tbuild:1.0\tnode\t/srv/app\t55555\t0\t1',
    '%0\tduplicate:0.0\tbash\t/tmp\t999\t0\t0',
    'malformed-no-tabs',
    'notpane\tsess:0.0\tbash\t/tmp\t111\t0\t0',
    '%3; rm -rf /\tevil:0.0\tsh\t/tmp\t222\t0\t0',
    '%4\tonly\tfour\tcolumns',
    '   ',
    '%5\tops:2.1\t\t/var/log\tnotapid\t0\t0',
  ].join('\n');

  const panes = parseTmuxPaneList(sample, fixedNow);
  assert.equal(panes.length, 4);

  assert.deepEqual(panes[0], {
    id: 'tmux-%0',
    kind: 'tmux',
    name: 'dev:0.0',
    shell: 'nvim',
    cwd: '/home/alice/my project',
    pid: 12345,
    status: 'running',
    exitCode: null,
    active: true,
    hasShellIntegration: false,
    lastCommand: 'nvim',
    bufferedBytes: 0,
    nextOffset: 0,
    createdAt: fixedNow,
    lastActivityAt: fixedNow,
  });

  assert.equal(panes[1].id, 'tmux-%1');
  assert.equal(panes[1].active, false);
  assert.equal(panes[1].status, 'running');

  assert.equal(panes[2].id, 'tmux-%2');
  assert.equal(panes[2].status, 'exited');
  assert.equal(panes[2].active, false);

  assert.equal(panes[3].id, 'tmux-%5');
  assert.equal(panes[3].shell, 'tmux');
  assert.equal(panes[3].lastCommand, null);
  assert.equal(panes[3].pid, null);

  assert.deepEqual(parseTmuxPaneList(''), []);
});

// ---------------------------------------------------------------------------
// 16. tmux pane ID validation & injection defense
// ---------------------------------------------------------------------------

test('tmux pane ID validation rejects injection payloads and accepts canonical %N and tmux-%N IDs', async () => {
  assert.equal(validateTmuxPaneId('%0'), '%0');
  assert.equal(validateTmuxPaneId('%42'), '%42');
  assert.equal(validateTmuxPaneId('tmux-%7'), '%7');

  const badIds = [
    '%0; rm -rf /',
    'tmux-%0; rm -rf /',
    '%0 && id',
    '%0\nid',
    '-t %0',
    'tmux-abc',
    'tmux-tmux-%0',
    ' %0',
    '%0 ',
    '',
    '0',
    '%',
  ];

  for (const bad of badIds) {
    assert.throws(
      () => validateTmuxPaneId(bad),
      (err: Error & { statusCode?: number; code?: string }) =>
        err.statusCode === 400 && err.code === 'invalid_tmux_pane',
      `Expected invalid pane ID "${bad}" to be rejected`,
    );
  }

  await assert.rejects(
    readTmuxPaneOutput('%0; rm -rf /'),
    (err: Error & { statusCode?: number }) => err.statusCode === 400,
  );
  await assert.rejects(
    sendTmuxInput('%0; rm -rf /', { signal: 'ctrl+c' }),
    (err: Error & { statusCode?: number }) => err.statusCode === 400,
  );
  await assert.rejects(
    runInTmuxPane('%0; rm -rf /', 'echo hi'),
    (err: Error & { statusCode?: number }) => err.statusCode === 400,
  );
  await assert.rejects(
    runInTmuxPane('tmux-%0', 'echo hi', { waitForPattern: '(a+)+$' }),
    (err: Error & { statusCode?: number }) => err.statusCode === 400,
  );

  if (process.platform === 'win32') {
    assert.equal(await isTmuxAvailable(), false);
    assert.deepEqual(await listTmuxPanes(), []);
  }
});

// ---------------------------------------------------------------------------
// 17. tmux ANSI stripping, secret redaction, send-keys mapping & output delta
// ---------------------------------------------------------------------------

test('tmux output pipeline strips ANSI, redacts secrets, slices lastLines, maps send-keys safely, and computes deltas', () => {
  const fakeAws = 'AKIA1234567890ABCDEF';
  const fakeGoogle = `AIza${'A1b2C3d4E5'.repeat(3)}12345`;
  const raw =
    '\x1b[32mline1\x1b[0m\r\n' +
    `\x1b[31mAWS=${fakeAws}\x1b[0m\r\n` +
    `\x1b[36mG=${fakeGoogle}\x1b[0m\r\n`;

  let hits = 0;
  const cleaned = processTmuxOutput(raw, {
    rawAnsi: false,
    onRedacted: n => {
      hits += n;
    },
  });
  assert.ok(!cleaned.output.includes('\x1b['), 'ANSI escape leaked');
  assert.ok(!cleaned.output.includes(fakeAws), 'AWS key leaked');
  assert.ok(!cleaned.output.includes(fakeGoogle), 'Google key leaked');
  assert.ok(cleaned.output.includes('[REDACTED_SECRET]'));
  assert.equal(cleaned.truncated, false);
  assert.ok(hits >= 2);

  const rawPreserved = processTmuxOutput(raw, { rawAnsi: true, lastLines: 2 });
  assert.ok(rawPreserved.output.includes('\x1b[31m'));
  assert.ok(!rawPreserved.output.includes('line1'));
  assert.ok(!rawPreserved.output.includes(fakeAws));
  assert.equal(rawPreserved.truncated, true);

  // send-keys argument construction
  const sigC = buildTmuxSendKeyInvocations('tmux-%3', { signal: 'ctrl+c' });
  assert.deepEqual(sigC.argsList, [['send-keys', '-t', '%3', 'C-c']]);
  assert.deepEqual(buildTmuxSendKeyInvocations('%3', { signal: 'ctrl+d' }).argsList, [['send-keys', '-t', '%3', 'C-d']]);
  assert.deepEqual(buildTmuxSendKeyInvocations('%3', { signal: 'enter' }).argsList, [['send-keys', '-t', '%3', 'Enter']]);
  assert.deepEqual(buildTmuxSendKeyInvocations('%3', { signal: 'escape' }).argsList, [['send-keys', '-t', '%3', 'Escape']]);

  const litText = buildTmuxSendKeyInvocations('%3', { text: '-l -- dangerous' });
  assert.deepEqual(litText.argsList, [
    ['send-keys', '-t', '%3', '-l', '--', '-l -- dangerous'],
    ['send-keys', '-t', '%3', 'Enter'],
  ]);

  const noNl = buildTmuxSendKeyInvocations('%3', { text: 'y', appendNewline: false });
  assert.deepEqual(noNl.argsList, [['send-keys', '-t', '%3', '-l', '--', 'y']]);

  assert.throws(
    () => buildTmuxSendKeyInvocations('%3', { text: 'bad\0nul' }),
    (err: Error & { statusCode?: number }) => err.statusCode === 400,
  );

  // Delta extraction across append, scrollback shift, and unchanged screen
  assert.equal(computeTmuxOutputDelta('a\nb\n', 'a\nb\nc\nd\n'), 'c\nd');
  assert.equal(computeTmuxOutputDelta('L1\nL2\nL3\nL4', 'L3\nL4\nL5\nL6'), 'L5\nL6');
  assert.equal(computeTmuxOutputDelta('same\n', 'same\n'), '');
  assert.equal(computeTmuxOutputDelta('old1\nold2', 'cleared-screen'), 'cleared-screen');
});
