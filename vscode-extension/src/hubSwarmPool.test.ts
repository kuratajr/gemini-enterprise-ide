import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_SWARM_LOG_BUFFER_BYTES,
  HubSwarmAgentPool,
  SWARM_CLI_ENGINES,
  detectInstalledCliAgents,
  unwrapWindowsCmdShim,
  type SwarmCliEngine,
} from './hubSwarmPool.ts';
import { getSafeGitPrefixArgs } from './hubSecurity.ts';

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

async function waitForPidDead(pid: number, maxMs: number = 3000): Promise<boolean> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise(r => setTimeout(r, 40));
  }
  return !isPidAlive(pid);
}

function runGitSync(args: string[], cwd: string): string {
  const res = childProcess.spawnSync('git', [...getSafeGitPrefixArgs(), '--no-pager', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout;
}

function initTempGitRepo(prefix: string): string {
  const dir = makeTempDir(prefix);
  runGitSync(['init'], dir);
  runGitSync(['config', 'user.name', 'Swarm Test'], dir);
  runGitSync(['config', 'user.email', 'swarm-test@local.invalid'], dir);
  runGitSync(['config', 'core.autocrlf', 'false'], dir);
  fs.writeFileSync(path.join(dir, 'shared.txt'), 'initial-shared\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'keep.txt'), 'initial-keep\n', 'utf8');
  runGitSync(['add', '-A'], dir);
  runGitSync(['commit', '-m', 'initial commit'], dir);
  return dir;
}

/**
 * Creates a small cross-OS Node.js mock CLI script whose behavior is driven by
 * the JSON payload passed in `prompt` (via resolveCliCommand).
 */
function createMockCliScript(dir: string): string {
  const scriptPath = path.join(dir, 'mock-cli.mjs');
  const source = `
import fs from 'node:fs';
import path from 'node:path';

const raw = process.argv[2] || '{}';
const cfg = JSON.parse(raw);

const sleep = ms => new Promise(r => setTimeout(r, ms));

if (Array.isArray(cfg.linesBefore)) {
  for (const line of cfg.linesBefore) {
    process.stdout.write(line + '\\n');
  }
}

if (typeof cfg.stderrLine === 'string') {
  process.stderr.write(cfg.stderrLine + '\\n');
}

if (typeof cfg.bigOutputBytes === 'number' && cfg.bigOutputBytes > 0) {
  const chunk = 'tieng-viet-tiếng-Việt-0123456789abcdef\\n';
  const chunkBytes = Buffer.byteLength(chunk, 'utf8');
  let written = 0;
  while (written < cfg.bigOutputBytes) {
    if (!process.stdout.write(chunk)) {
      await new Promise(r => process.stdout.once('drain', r));
    }
    written += chunkBytes;
  }
}

if (typeof cfg.sleepMs === 'number' && cfg.sleepMs > 0) {
  await sleep(cfg.sleepMs);
}

if (cfg.writeFiles && typeof cfg.writeFiles === 'object') {
  for (const [rel, content] of Object.entries(cfg.writeFiles)) {
    const target = path.join(process.cwd(), rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, String(content), 'utf8');
  }
}

if (Array.isArray(cfg.linesAfter)) {
  for (const line of cfg.linesAfter) {
    process.stdout.write(line + '\\n');
  }
}

process.exitCode = typeof cfg.exitCode === 'number' ? cfg.exitCode : 0;
`;
  fs.writeFileSync(scriptPath, source, 'utf8');
  return scriptPath;
}

function makePoolWithMock(
  mockScriptPath: string,
  extra?: { maxConcurrent?: number; onRedacted?: (n: number) => void },
): HubSwarmAgentPool {
  return new HubSwarmAgentPool({
    maxConcurrent: extra?.maxConcurrent,
    onRedacted: extra?.onRedacted,
    resolveCliCommand: (_engine: SwarmCliEngine, prompt: string) => ({
      command: process.execPath,
      args: [mockScriptPath, prompt],
    }),
  });
}

// ---------------------------------------------------------------------------
// 1. Parallel fan-out of 4 concurrent agents + concurrency cap queueing
// ---------------------------------------------------------------------------

test('spawnBatch executes 4 agents concurrently in parallel and enforces concurrency cap queueing', async () => {
  const tmpDir = makeTempDir('swarm-pool-parallel-');
  const mockScript = createMockCliScript(tmpDir);
  const pool = makePoolWithMock(mockScript, { maxConcurrent: 4 });

  try {
    // Part A: 4 concurrent agents each sleeping 350ms must overlap in parallel
    const tSpawnStart = Date.now();
    const runs = await pool.spawnBatch([
      { name: 'w1', engine: 'claude', prompt: JSON.stringify({ sleepMs: 350, linesAfter: ['done-1'] }), cwd: tmpDir },
      { name: 'w2', engine: 'codex', prompt: JSON.stringify({ sleepMs: 350, linesAfter: ['done-2'] }), cwd: tmpDir },
      { name: 'w3', engine: 'gemini', prompt: JSON.stringify({ sleepMs: 350, linesAfter: ['done-3'] }), cwd: tmpDir },
      { name: 'w4', engine: 'agy', prompt: JSON.stringify({ sleepMs: 350, linesAfter: ['done-4'] }), cwd: tmpDir },
    ]);
    const spawnElapsed = Date.now() - tSpawnStart;

    assert.equal(runs.length, 4);
    assert.ok(spawnElapsed < 300, `spawnBatch should return non-blocking quickly, took ${spawnElapsed}ms`);

    const summaryDuring = pool.getSummary();
    assert.equal(summaryDuring.maxConcurrent, 4);
    assert.equal(summaryDuring.running, 4);
    assert.equal(summaryDuring.queued, 0);

    const waited = await pool.wait({
      runIds: runs.map(r => r.runId),
      waitFor: 'all',
      timeoutSec: 15,
    });
    const totalElapsed = Date.now() - tSpawnStart;

    assert.equal(waited.settled, true);
    assert.equal(waited.completedCount, 4);
    assert.equal(waited.activeCount, 0);
    for (const r of waited.runs) {
      assert.equal(r.status, 'succeeded', `Run ${r.name} failed: ${r.error}`);
      assert.equal(r.exitCode, 0);
    }

    // True parallelism proof (CPU-load invariant): all 4 overlap simultaneously AND wall time
    // is well below the sum of individual run durations.
    const maxStartedAt = Math.max(...waited.runs.map(r => r.startedAt ?? 0));
    const minFinishedAt = Math.min(...waited.runs.map(r => r.finishedAt ?? Number.MAX_SAFE_INTEGER));
    const sumDurations = waited.runs.reduce((acc, r) => acc + Math.max(0, (r.finishedAt ?? 0) - (r.startedAt ?? 0)), 0);
    assert.ok(
      maxStartedAt < minFinishedAt,
      `Expected all 4 agents to overlap (maxStartedAt=${maxStartedAt} < minFinishedAt=${minFinishedAt})`,
    );
    assert.ok(
      totalElapsed < Math.max(1500, sumDurations * 0.75),
      `Expected parallel wall time (${totalElapsed}ms) < 75% of sequential sum (${sumDurations}ms)`,
    );

    // Part B: Concurrency cap queueing (clamping 1..10 + queueing at maxConcurrent=2)
    pool.setMaxConcurrent(0);
    assert.equal(pool.list().maxConcurrent, 1);
    pool.setMaxConcurrent(99);
    assert.equal(pool.list().maxConcurrent, 10);
    pool.setMaxConcurrent(2);
    assert.equal(pool.list().maxConcurrent, 2);

    const tCapStart = Date.now();
    const cappedRuns = await pool.spawnBatch([
      { name: 'q1', engine: 'claude', prompt: JSON.stringify({ sleepMs: 250 }), cwd: tmpDir },
      { name: 'q2', engine: 'codex', prompt: JSON.stringify({ sleepMs: 250 }), cwd: tmpDir },
      { name: 'q3', engine: 'gemini', prompt: JSON.stringify({ sleepMs: 250 }), cwd: tmpDir },
      { name: 'q4', engine: 'agy', prompt: JSON.stringify({ sleepMs: 250 }), cwd: tmpDir },
    ]);

    const midSummary = pool.list();
    assert.equal(midSummary.running, 2);
    assert.equal(midSummary.queued, 2);

    const cappedWait = await pool.wait({
      runIds: cappedRuns.map(r => r.runId),
      waitFor: 'all',
      timeoutSec: 15,
    });
    const capElapsed = Date.now() - tCapStart;
    assert.equal(cappedWait.settled, true);
    assert.equal(cappedWait.completedCount, 4);
    assert.ok(capElapsed >= 450, `Expected 2 waves of ~250ms (>= 450ms), got ${capElapsed}ms`);
  } finally {
    await pool.disposeAll();
    await removeTempDir(tmpDir);
  }
});

// ---------------------------------------------------------------------------
// 2. Event-driven wait({ waitFor: 'any' }) and wait({ waitFor: 'all' })
// ---------------------------------------------------------------------------

test('wait supports event-driven waitFor="any", waitFor="all", and timeout wakeup', async () => {
  const tmpDir = makeTempDir('swarm-pool-wait-');
  const mockScript = createMockCliScript(tmpDir);
  const pool = makePoolWithMock(mockScript, { maxConcurrent: 4 });

  try {
    const t0 = Date.now();
    const runs = await pool.spawnBatch([
      { name: 'fast', engine: 'claude', prompt: JSON.stringify({ sleepMs: 120, linesAfter: ['fast-ok'] }), cwd: tmpDir },
      { name: 'slow', engine: 'codex', prompt: JSON.stringify({ sleepMs: 1800, linesAfter: ['slow-ok'] }), cwd: tmpDir },
    ]);
    const runIds = runs.map(r => r.runId);

    const anyRes = await pool.wait({ runIds, waitFor: 'any', timeoutSec: 10 });
    const anyElapsed = Date.now() - t0;

    assert.equal(anyRes.settled, true);
    assert.equal(anyRes.completedCount, 1);
    assert.equal(anyRes.activeCount, 1);
    assert.ok(anyElapsed < 1600, `waitFor="any" should wake up before slow finishes (got ${anyElapsed}ms)`);

    const fastRec = anyRes.runs.find(r => r.name === 'fast');
    const slowRec = anyRes.runs.find(r => r.name === 'slow');
    assert.equal(fastRec?.status, 'succeeded');
    assert.equal(slowRec?.status, 'running');

    // Short timeout before slow finishes must return settled=false
    const shortTimeout = await pool.wait({ runIds, waitFor: 'all', timeoutSec: 0.1 });
    assert.equal(shortTimeout.settled, false);
    assert.equal(shortTimeout.activeCount, 1);

    // Full waitFor="all" resolves when slow finishes
    const allRes = await pool.wait({ runIds, waitFor: 'all', timeoutSec: 10 });
    assert.equal(allRes.settled, true);
    assert.equal(allRes.completedCount, 2);
    assert.equal(allRes.activeCount, 0);
    assert.equal(allRes.runs.find(r => r.name === 'slow')?.status, 'succeeded');
  } finally {
    await pool.disposeAll();
    await removeTempDir(tmpDir);
  }
});

// ---------------------------------------------------------------------------
// 3. Streaming readLogs({ sinceOffset }), lastLines, secret redaction & 256 KiB ring cap
// ---------------------------------------------------------------------------

test('readLogs streams via sinceOffset, slices lastLines, redacts AWS/GitHub secrets, and caps ring at 256 KiB', async () => {
  const tmpDir = makeTempDir('swarm-pool-logs-');
  const mockScript = createMockCliScript(tmpDir);
  let redactedEvents = 0;
  const pool = makePoolWithMock(mockScript, {
    maxConcurrent: 4,
    onRedacted: n => {
      redactedEvents += n;
    },
  });

  try {
    const awsKey = 'AKIAIOSFODNN7EXAMPLE';
    const ghToken = 'ghp_1234567890abcdefghij123456';

    const [run] = await pool.spawnBatch([
      {
        name: 'logger',
        engine: 'gemini',
        prompt: JSON.stringify({
          linesBefore: [
            `\x1b[32mphase-1\x1b[0m aws=${awsKey}`,
            `github=${ghToken}`,
          ],
          sleepMs: 500,
          linesAfter: ['phase-2-line-a', 'phase-2-line-b', 'phase-2-line-c'],
        }),
        cwd: tmpDir,
      },
    ]);

    // Wait for both phase-1 lines to flush through stdout while the process is still sleeping
    const deadline = Date.now() + 3000;
    let firstRead = pool.readLogs(run.runId);
    while (!firstRead.output.includes('github=[REDACTED_SECRET]') && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 25));
      firstRead = pool.readLogs(run.runId);
    }

    assert.equal(firstRead.ok, true);
    assert.ok(firstRead.output.includes('phase-1'), `Expected phase-1 in: ${firstRead.output}`);
    assert.ok(!firstRead.output.includes(awsKey), 'AWS access key must be redacted');
    assert.ok(!firstRead.output.includes(ghToken), 'GitHub token must be redacted');
    assert.ok(firstRead.output.includes('[REDACTED_SECRET]'));
    assert.ok(!firstRead.output.includes('\x1b['), 'ANSI codes must be stripped');
    assert.ok(redactedEvents >= 2, `Expected at least 2 redactions, got ${redactedEvents}`);

    // Wait for run completion, then read strictly incremental bytes from firstRead.nextOffset
    await pool.wait({ runIds: [run.runId], waitFor: 'all', timeoutSec: 10 });

    const deltaRead = pool.readLogs(run.runId, { sinceOffset: firstRead.nextOffset });
    assert.equal(deltaRead.ok, true);
    assert.equal(deltaRead.startOffset, firstRead.nextOffset);
    assert.ok(!deltaRead.output.includes('phase-1'), 'Incremental read must not repeat earlier bytes');
    assert.ok(deltaRead.output.includes('phase-2-line-a'));
    assert.ok(deltaRead.output.includes('phase-2-line-c'));

    // lastLines slicing
    const tailRead = pool.readLogs(run.runId, { lastLines: 2 });
    assert.equal(tailRead.ok, true);
    assert.equal(tailRead.truncated, true);
    assert.equal(tailRead.output, 'phase-2-line-b\nphase-2-line-c\n');

    // Ring buffer 256 KiB cap + UTF-8 wrap safety
    const [bigRun] = await pool.spawnBatch([
      {
        name: 'big-logger',
        engine: 'claude',
        prompt: JSON.stringify({ bigOutputBytes: DEFAULT_SWARM_LOG_BUFFER_BYTES + 64 * 1024 }),
        cwd: tmpDir,
      },
    ]);
    await pool.wait({ runIds: [bigRun.runId], waitFor: 'all', timeoutSec: 15 });

    const bigRecord = pool.get(bigRun.runId);
    assert.ok(bigRecord !== null);
    assert.equal(bigRecord.bufferedBytes, DEFAULT_SWARM_LOG_BUFFER_BYTES);
    assert.ok(bigRecord.nextOffset > DEFAULT_SWARM_LOG_BUFFER_BYTES);

    const wrapped = pool.readLogs(bigRun.runId, { sinceOffset: 0 });
    assert.equal(wrapped.truncated, true);
    assert.ok(wrapped.startOffset > 0);
    assert.ok(!wrapped.output.includes('\uFFFD'), 'Wrapped UTF-8 ring boundary must not emit U+FFFD');
  } finally {
    await pool.disposeAll();
    await removeTempDir(tmpDir);
  }
});

// ---------------------------------------------------------------------------
// 4. cancel(runId) and cancel(undefined, true) killing stuck children cleanly
// ---------------------------------------------------------------------------

test('cancel(runId) and cancel(undefined, true) kill stuck child processes cleanly', async () => {
  const tmpDir = makeTempDir('swarm-pool-cancel-');
  const mockScript = createMockCliScript(tmpDir);
  const pool = makePoolWithMock(mockScript, { maxConcurrent: 2 });

  try {
    // Part A: single run cancellation
    const [stuck] = await pool.spawnBatch([
      { name: 'stuck-one', engine: 'claude', prompt: JSON.stringify({ sleepMs: 30_000 }), cwd: tmpDir },
    ]);

    // Wait briefly until PID is recorded
    let pid: number | null = stuck.pid;
    const pidDeadline = Date.now() + 2000;
    while (!pid && Date.now() < pidDeadline) {
      await new Promise(r => setTimeout(r, 20));
      pid = pool.get(stuck.runId)?.pid ?? null;
    }
    assert.ok(typeof pid === 'number' && pid > 0, 'Expected active child PID');

    const waitPromise = pool.wait({ runIds: [stuck.runId], waitFor: 'all', timeoutSec: 10 });
    const cancelRes = pool.cancel(stuck.runId);
    assert.deepEqual(cancelRes, { ok: true, cancelled: [stuck.runId] });

    const waited = await waitPromise;
    assert.equal(waited.settled, true);
    assert.equal(waited.runs[0].status, 'cancelled');
    assert.equal(await waitForPidDead(pid), true, `Child PID ${pid} should be terminated`);

    // Part B: cancel all (2 running + 1 queued)
    const batch = await pool.spawnBatch([
      { name: 'stuck-a', engine: 'claude', prompt: JSON.stringify({ sleepMs: 30_000 }), cwd: tmpDir },
      { name: 'stuck-b', engine: 'codex', prompt: JSON.stringify({ sleepMs: 30_000 }), cwd: tmpDir },
      { name: 'queued-c', engine: 'gemini', prompt: JSON.stringify({ sleepMs: 30_000 }), cwd: tmpDir },
    ]);

    const activePids: number[] = [];
    const batchDeadline = Date.now() + 2000;
    while (activePids.length < 2 && Date.now() < batchDeadline) {
      activePids.length = 0;
      for (const r of batch) {
        const cur = pool.get(r.runId);
        if (cur?.pid) activePids.push(cur.pid);
      }
      if (activePids.length < 2) await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(activePids.length, 2);

    const cancelAllRes = pool.cancel(undefined, true);
    assert.equal(cancelAllRes.ok, true);
    assert.equal(cancelAllRes.cancelled.length, 3);

    for (const p of activePids) {
      assert.equal(await waitForPidDead(p), true, `Child PID ${p} should be terminated by cancel(all)`);
    }

    const summary = pool.list();
    assert.equal(summary.running, 0);
    assert.equal(summary.queued, 0);
    for (const r of batch) {
      assert.equal(pool.get(r.runId)?.status, 'cancelled');
    }
  } finally {
    await pool.disposeAll();
    await removeTempDir(tmpDir);
  }
});

// ---------------------------------------------------------------------------
// 5. Auto Git Worktree lifecycle: spawn -> review -> clean merge, squash merge & conflict abort
// ---------------------------------------------------------------------------

test('worktree lifecycle supports reviewWorktree (tracked+untracked), clean merge, squash merge, and conflict abort', async () => {
  const repoDir = initTempGitRepo('swarm-pool-repo-');
  const scriptDir = makeTempDir('swarm-pool-wt-script-');
  const mockScript = createMockCliScript(scriptDir);
  const pool = makePoolWithMock(mockScript, { maxConcurrent: 4 });

  try {
    // 5A. Clean merge with modified tracked file + brand-new untracked file + cleanup
    const [cleanRun] = await pool.spawnBatch([
      {
        name: 'Feature Alpha',
        role: 'implementer',
        engine: 'claude',
        cwd: repoDir,
        worktree: true,
        prompt: JSON.stringify({
          writeFiles: {
            'keep.txt': 'initial-keep\nadded-by-alpha\n',
            'src/new-alpha.ts': 'export const alpha = 42;\n',
          },
          linesAfter: ['alpha-done'],
        }),
      },
    ]);

    assert.ok(cleanRun.worktreePath !== null);
    assert.ok(cleanRun.worktreeBranch !== null);
    assert.ok(cleanRun.worktreePath.includes(`${path.sep}.worktrees${path.sep}swarm-feature-alpha-`));
    assert.ok(cleanRun.worktreeBranch.startsWith('swarm/feature-alpha-'));
    assert.equal(cleanRun.baseRepoDir, path.resolve(repoDir));
    assert.equal(fs.existsSync(cleanRun.worktreePath), true);

    const waitClean = await pool.wait({ runIds: [cleanRun.runId], waitFor: 'all', timeoutSec: 15 });
    assert.equal(waitClean.runs[0].status, 'succeeded');
    assert.ok(waitClean.runs[0].changedFiles.includes('keep.txt'));
    assert.ok(waitClean.runs[0].changedFiles.includes('src/new-alpha.ts'));

    // reviewWorktree must capture statusShort, diffStat, tracked diff AND untracked new-alpha.ts
    const review = await pool.reviewWorktree(cleanRun.runId);
    assert.equal(review.ok, true);
    assert.equal(review.runId, cleanRun.runId);
    assert.equal(review.worktreeBranch, cleanRun.worktreeBranch);
    assert.ok(review.statusShort.includes('keep.txt'));
    assert.ok(review.statusShort.includes('new-alpha.ts'));
    assert.ok(review.diffStat.includes('keep.txt'));
    assert.ok(review.diff.includes('+added-by-alpha'));
    assert.ok(review.diff.includes('export const alpha = 42;'));
    assert.equal(review.truncated, false);

    // mergeWorktree (strategy: 'merge', cleanup: true) auto-commits, merges, and removes worktree + branch
    const mergeRes = await pool.mergeWorktree(cleanRun.runId, { strategy: 'merge', cleanup: true });
    assert.equal(mergeRes.ok, true, `Unexpected merge failure: ${mergeRes.message}`);
    assert.equal(mergeRes.strategy, 'merge');
    assert.equal(mergeRes.merged, true);
    assert.equal(mergeRes.conflict, false);
    assert.deepEqual(mergeRes.conflictFiles, []);
    assert.equal(mergeRes.cleanedUp, true);

    assert.equal(fs.readFileSync(path.join(repoDir, 'keep.txt'), 'utf8'), 'initial-keep\nadded-by-alpha\n');
    assert.equal(fs.readFileSync(path.join(repoDir, 'src/new-alpha.ts'), 'utf8'), 'export const alpha = 42;\n');
    assert.equal(fs.existsSync(cleanRun.worktreePath), false, 'Worktree directory should be cleaned up');
    const branchesAfterMerge = runGitSync(['branch', '--list', cleanRun.worktreeBranch], repoDir).trim();
    assert.equal(branchesAfterMerge, '', 'Swarm branch should be deleted after cleanup');

    // 5B. Squash merge strategy
    const [squashRun] = await pool.spawnBatch([
      {
        name: 'squash-beta',
        engine: 'codex',
        cwd: repoDir,
        worktree: true,
        prompt: JSON.stringify({
          writeFiles: { 'beta.txt': 'squashed-content\n' },
        }),
      },
    ]);
    await pool.wait({ runIds: [squashRun.runId], waitFor: 'all', timeoutSec: 15 });

    const squashRes = await pool.mergeWorktree(squashRun.runId, { strategy: 'squash', cleanup: true });
    assert.equal(squashRes.ok, true, `Unexpected squash failure: ${squashRes.message}`);
    assert.equal(squashRes.strategy, 'squash');
    assert.equal(squashRes.merged, true);
    assert.equal(squashRes.cleanedUp, true);
    assert.equal(fs.readFileSync(path.join(repoDir, 'beta.txt'), 'utf8'), 'squashed-content\n');
    assert.equal(fs.existsSync(squashRun.worktreePath!), false);

    // 5C. Conflict abort preserving worktree (for both merge and squash strategies)
    const [conflictRun] = await pool.spawnBatch([
      {
        name: 'conflict-gamma',
        engine: 'agy',
        cwd: repoDir,
        worktree: true,
        prompt: JSON.stringify({
          writeFiles: { 'shared.txt': 'gamma-conflicting-line\n' },
        }),
      },
    ]);
    await pool.wait({ runIds: [conflictRun.runId], waitFor: 'all', timeoutSec: 15 });

    // Create a conflicting commit on the base repo's current branch
    fs.writeFileSync(path.join(repoDir, 'shared.txt'), 'base-conflicting-line\n', 'utf8');
    runGitSync(['add', 'shared.txt'], repoDir);
    runGitSync(['commit', '-m', 'base conflicting edit'], repoDir);

    const conflictMerge = await pool.mergeWorktree(conflictRun.runId, { strategy: 'merge', cleanup: true });
    assert.equal(conflictMerge.ok, false);
    assert.equal(conflictMerge.merged, false);
    assert.equal(conflictMerge.conflict, true);
    assert.ok(conflictMerge.conflictFiles.includes('shared.txt'));
    assert.equal(conflictMerge.cleanedUp, false);

    // Base repo must be cleanly aborted (no conflict markers, no unmerged state) and worktree preserved intact
    assert.equal(fs.readFileSync(path.join(repoDir, 'shared.txt'), 'utf8'), 'base-conflicting-line\n');
    assert.equal(runGitSync(['diff', '--name-only', '--diff-filter=U'], repoDir).trim(), '');
    assert.equal(fs.existsSync(conflictRun.worktreePath!), true, 'Conflicting worktree must remain intact');

    // Squash conflict must also abort cleanly and preserve worktree
    const conflictSquash = await pool.mergeWorktree(conflictRun.runId, { strategy: 'squash', cleanup: true });
    assert.equal(conflictSquash.ok, false);
    assert.equal(conflictSquash.merged, false);
    assert.equal(conflictSquash.conflict, true);
    assert.ok(conflictSquash.conflictFiles.includes('shared.txt'));
    assert.equal(conflictSquash.cleanedUp, false);
    assert.equal(fs.readFileSync(path.join(repoDir, 'shared.txt'), 'utf8'), 'base-conflicting-line\n');
    assert.equal(runGitSync(['diff', '--name-only', '--diff-filter=U'], repoDir).trim(), '');
    assert.equal(fs.existsSync(conflictRun.worktreePath!), true);
  } finally {
    await pool.disposeAll();
    await removeTempDir(repoDir);
    await removeTempDir(scriptDir);
  }
});

// ---------------------------------------------------------------------------
// 6. detectInstalledCliAgents() + Windows .cmd shim unwrapping + timeout enforcement
// ---------------------------------------------------------------------------

test('detectInstalledCliAgents returns all 4 engines cleanly', () => {
  const detected = detectInstalledCliAgents();
  assert.equal(detected.length, SWARM_CLI_ENGINES.length);
  assert.deepEqual(
    detected.map(d => d.engine),
    ['claude', 'codex', 'gemini', 'agy'],
  );
  for (const item of detected) {
    assert.equal(typeof item.installed, 'boolean');
    if (item.installed) {
      assert.equal(typeof item.path, 'string');
      assert.ok(item.path!.length > 0);
      assert.equal(fs.existsSync(item.path!), true, `Reported CLI path must exist: ${item.path}`);
    } else {
      assert.equal(item.path, null);
    }
  }
});

test('unwrapWindowsCmdShim safely unwraps npm/pnpm .cmd shims to node without shell parsing', async () => {
  const tmpDir = makeTempDir('swarm-pool-shim-');
  try {
    const cliDir = path.join(tmpDir, 'node_modules', 'demo-cli', 'bin');
    fs.mkdirSync(cliDir, { recursive: true });
    const cliJs = path.join(cliDir, 'cli.js');
    fs.writeFileSync(cliJs, 'console.log(process.argv.slice(2).join("|"));\n', 'utf8');

    const npmCmd = path.join(tmpDir, 'demo-npm.cmd');
    fs.writeFileSync(
      npmCmd,
      '@ECHO off\r\nSET dp0=%~dp0\r\n"%_prog%"  "%dp0%\\node_modules\\demo-cli\\bin\\cli.js" %*\r\n',
      'utf8',
    );
    const pnpmCmd = path.join(tmpDir, 'demo-pnpm.cmd');
    fs.writeFileSync(
      pnpmCmd,
      '@echo off\r\nnode "%~dp0\\node_modules\\demo-cli\\bin\\cli.js" %*\r\n',
      'utf8',
    );

    const dangerousPrompt = 'fix bug & echo PWNED | calc %PATH%\nline2 "quoted"';
    const unwrappedNpm = unwrapWindowsCmdShim(npmCmd, ['-p', dangerousPrompt]);
    assert.ok(unwrappedNpm !== null);
    assert.equal(path.resolve(unwrappedNpm.args[0]), path.resolve(cliJs));
    assert.equal(unwrappedNpm.args[1], '-p');
    assert.equal(unwrappedNpm.args[2], dangerousPrompt);

    const unwrappedPnpm = unwrapWindowsCmdShim(pnpmCmd, ['exec', dangerousPrompt]);
    assert.ok(unwrappedPnpm !== null);
    assert.equal(path.resolve(unwrappedPnpm.args[0]), path.resolve(cliJs));
    assert.equal(unwrappedPnpm.args[2], dangerousPrompt);
  } finally {
    await removeTempDir(tmpDir);
  }
});

test('run timeoutSec kills hanging agent and transitions status to timed_out', async () => {
  const tmpDir = makeTempDir('swarm-pool-timeout-');
  const mockScript = createMockCliScript(tmpDir);
  const pool = makePoolWithMock(mockScript, { maxConcurrent: 2 });

  try {
    const [run] = await pool.spawnBatch([
      {
        name: 'timeout-worker',
        engine: 'claude',
        cwd: tmpDir,
        timeoutSec: 1,
        prompt: JSON.stringify({ sleepMs: 15_000 }),
      },
    ]);

    const waited = await pool.wait({ runIds: [run.runId], waitFor: 'all', timeoutSec: 10 });
    assert.equal(waited.settled, true);
    assert.equal(waited.runs[0].status, 'timed_out');
    assert.ok(waited.runs[0].error?.includes('Timed out'));
  } finally {
    await pool.disposeAll();
    await removeTempDir(tmpDir);
  }
});
