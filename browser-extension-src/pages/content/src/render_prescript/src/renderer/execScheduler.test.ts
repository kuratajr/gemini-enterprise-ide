// Run: npx -y pnpm@9.15.1 dlx tsx --test pages/content/src/render_prescript/src/renderer/execScheduler.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ToolExecBarrierScheduler,
  consumeSpeculative,
  deriveToolResourceKey,
  getActiveCount,
  getPendingCount,
  speculateRead,
} from './execScheduler';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

const createDeferred = <T = void>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const flushMicrotasks = async (turns = 4): Promise<void> => {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
};

test('consecutive readOnly tasks truly overlap in parallel and return exact values', async () => {
  const scheduler = new ToolExecBarrierScheduler();
  const gates = [createDeferred<string>(), createDeferred<string>(), createDeferred<string>(), createDeferred<string>()];
  const started: number[] = [];
  let maxObservedActive = 0;

  const promises = gates.map((gate, idx) =>
    scheduler.enqueue({
      readOnly: true,
      task: async () => {
        started.push(idx);
        maxObservedActive = Math.max(maxObservedActive, scheduler.getActiveCount());
        return gate.promise;
      },
    }),
  );

  // All 4 read-only tasks must be running concurrently before any gate resolves.
  assert.deepEqual(started, [0, 1, 2, 3]);
  assert.equal(maxObservedActive, 4);
  assert.equal(scheduler.getActiveCount(), 4);
  assert.equal(scheduler.getPendingCount(), 0);
  assert.equal(getActiveCount(scheduler), 4);
  assert.equal(getPendingCount(scheduler), 0);

  // Resolve out of order to prove independence.
  gates[2].resolve('r2');
  gates[0].resolve('r0');
  gates[3].resolve('r3');
  gates[1].resolve('r1');

  const results = await Promise.all(promises);
  assert.deepEqual(results, ['r0', 'r1', 'r2', 'r3']);
  assert.equal(scheduler.getActiveCount(), 0);
  assert.equal(scheduler.getPendingCount(), 0);
});

test('enforces default maxReadConcurrency of 10 and drains queued reads as slots free', async () => {
  const scheduler = new ToolExecBarrierScheduler();
  assert.equal(scheduler.getMaxReadConcurrency(), 10);

  const gates = Array.from({ length: 14 }, () => createDeferred<number>());
  const started: number[] = [];
  let maxObservedActive = 0;

  const promises = gates.map((gate, idx) =>
    scheduler.enqueue({
      readOnly: true,
      task: async () => {
        started.push(idx);
        maxObservedActive = Math.max(maxObservedActive, scheduler.getActiveCount());
        return gate.promise;
      },
    }),
  );

  assert.deepEqual(started, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(maxObservedActive, 10);
  assert.equal(scheduler.getActiveCount(), 10);
  assert.equal(scheduler.getPendingCount(), 4);

  // Free 2 slots -> tasks 10 and 11 should immediately start, keeping active at 10.
  gates[1].resolve(1);
  gates[4].resolve(4);
  await flushMicrotasks();

  assert.deepEqual(started, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.equal(scheduler.getActiveCount(), 10);
  assert.equal(scheduler.getPendingCount(), 2);

  // Resolve remaining gates.
  for (let i = 0; i < gates.length; i++) {
    if (i !== 1 && i !== 4) {
      gates[i].resolve(i);
    }
  }

  const results = await Promise.all(promises);
  assert.deepEqual(results, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  assert.equal(maxObservedActive, 10);
  assert.equal(scheduler.getActiveCount(), 0);
  assert.equal(scheduler.getPendingCount(), 0);
});

test('respects custom maxReadConcurrency (number, options object, and 1..16 clamping)', async () => {
  const byNumber = new ToolExecBarrierScheduler(3);
  assert.equal(byNumber.getMaxReadConcurrency(), 3);

  const byOptions = new ToolExecBarrierScheduler({ maxReadConcurrency: 2 });
  assert.equal(byOptions.getMaxReadConcurrency(), 2);

  const clampedZero = new ToolExecBarrierScheduler(0);
  assert.equal(clampedZero.getMaxReadConcurrency(), 1);

  const clampedNegative = new ToolExecBarrierScheduler(-10);
  assert.equal(clampedNegative.getMaxReadConcurrency(), 1);

  const clampedHigh = new ToolExecBarrierScheduler(64);
  assert.equal(clampedHigh.getMaxReadConcurrency(), 16);

  const clampedHighOptions = new ToolExecBarrierScheduler({ maxReadConcurrency: 99 });
  assert.equal(clampedHighOptions.getMaxReadConcurrency(), 16);

  const fallbackNaN = new ToolExecBarrierScheduler(Number.NaN);
  assert.equal(fallbackNaN.getMaxReadConcurrency(), 10);

  const gates = Array.from({ length: 5 }, () => createDeferred<void>());
  let maxObservedActive = 0;

  const promises = gates.map(gate =>
    byOptions.enqueue({
      readOnly: true,
      task: async () => {
        maxObservedActive = Math.max(maxObservedActive, byOptions.getActiveCount());
        await gate.promise;
      },
    }),
  );

  assert.equal(byOptions.getActiveCount(), 2);
  assert.equal(byOptions.getPendingCount(), 3);

  for (const gate of gates) {
    gate.resolve();
    await flushMicrotasks();
  }

  await Promise.all(promises);
  assert.equal(maxObservedActive, 2);
  assert.equal(byOptions.getActiveCount(), 0);
  assert.equal(byOptions.getPendingCount(), 0);
});

test('mutating/exec task acts as a strict FIFO barrier between read waves', async () => {
  const scheduler = new ToolExecBarrierScheduler(6);
  const events: string[] = [];

  const r1 = createDeferred<void>();
  const r2 = createDeferred<void>();
  const r3 = createDeferred<void>();
  const w1 = createDeferred<void>();
  const r4 = createDeferred<void>();
  const r5 = createDeferred<void>();

  const run = (name: string, readOnly: boolean, gate: Deferred<void>) =>
    scheduler.enqueue({
      readOnly,
      task: async () => {
        events.push(`start:${name}`);
        await gate.promise;
        events.push(`end:${name}`);
        return name;
      },
    });

  const pR1 = run('R1', true, r1);
  const pR2 = run('R2', true, r2);
  const pR3 = run('R3', true, r3);
  const pW1 = run('W1', false, w1);
  const pR4 = run('R4', true, r4);
  const pR5 = run('R5', true, r5);

  // Wave 1 reads run concurrently; W1 and Wave 2 reads must NOT start or jump ahead.
  assert.deepEqual(events, ['start:R1', 'start:R2', 'start:R3']);
  assert.equal(scheduler.getActiveCount(), 3);
  assert.equal(scheduler.getPendingCount(), 3);

  // Finishing only 2 of 3 Wave 1 reads must still keep W1, R4, R5 blocked.
  r1.resolve();
  r2.resolve();
  await flushMicrotasks();

  assert.equal(scheduler.getActiveCount(), 1);
  assert.equal(scheduler.getPendingCount(), 3);
  assert.ok(!events.includes('start:W1'), 'W1 must wait until all earlier reads finish');
  assert.ok(!events.includes('start:R4'), 'R4 must not jump ahead of W1 barrier');
  assert.ok(!events.includes('start:R5'), 'R5 must not jump ahead of W1 barrier');

  // Finishing final Wave 1 read starts W1 exclusively.
  r3.resolve();
  await flushMicrotasks();

  assert.equal(scheduler.getActiveCount(), 1);
  assert.equal(scheduler.getPendingCount(), 2);
  assert.ok(events.includes('start:W1'));
  assert.ok(!events.includes('start:R4'), 'R4 must wait until W1 finishes');
  assert.ok(!events.includes('start:R5'), 'R5 must wait until W1 finishes');

  // Finishing W1 releases BOTH R4 and R5 concurrently.
  w1.resolve();
  await flushMicrotasks();

  assert.equal(scheduler.getActiveCount(), 2);
  assert.equal(scheduler.getPendingCount(), 0);
  assert.ok(events.includes('start:R4'));
  assert.ok(events.includes('start:R5'));

  r4.resolve();
  r5.resolve();
  const settled = await Promise.all([pR1, pR2, pR3, pW1, pR4, pR5]);
  assert.deepEqual(settled, ['R1', 'R2', 'R3', 'W1', 'R4', 'R5']);

  // Verify strict temporal ordering invariants across barrier boundaries.
  const w1Start = events.indexOf('start:W1');
  const w1End = events.indexOf('end:W1');
  assert.ok(events.indexOf('end:R1') < w1Start);
  assert.ok(events.indexOf('end:R2') < w1Start);
  assert.ok(events.indexOf('end:R3') < w1Start);
  assert.ok(w1End < events.indexOf('start:R4'));
  assert.ok(w1End < events.indexOf('start:R5'));
  assert.equal(scheduler.getActiveCount(), 0);
  assert.equal(scheduler.getPendingCount(), 0);
});

test('consecutive write tasks execute strictly serially with exclusive activeCount = 1', async () => {
  const scheduler = new ToolExecBarrierScheduler(6);
  const w1 = createDeferred<void>();
  const w2 = createDeferred<void>();
  const r1 = createDeferred<void>();
  const r2 = createDeferred<void>();
  const w3 = createDeferred<void>();

  let maxActiveDuringWrite = 0;
  const order: string[] = [];

  const enqueueTracked = (label: string, readOnly: boolean, gate: Deferred<void>) =>
    scheduler.enqueue({
      readOnly,
      task: async () => {
        order.push(`start:${label}`);
        if (!readOnly) {
          maxActiveDuringWrite = Math.max(maxActiveDuringWrite, scheduler.getActiveCount());
        }
        await gate.promise;
        order.push(`end:${label}`);
      },
    });

  const p1 = enqueueTracked('W1', false, w1);
  const p2 = enqueueTracked('W2', false, w2);
  const p3 = enqueueTracked('R1', true, r1);
  const p4 = enqueueTracked('R2', true, r2);
  const p5 = enqueueTracked('W3', false, w3);

  assert.deepEqual(order, ['start:W1']);
  assert.equal(scheduler.getActiveCount(), 1);
  assert.equal(scheduler.getPendingCount(), 4);

  w1.resolve();
  await flushMicrotasks();
  assert.deepEqual(order, ['start:W1', 'end:W1', 'start:W2']);
  assert.equal(scheduler.getActiveCount(), 1);
  assert.equal(scheduler.getPendingCount(), 3);

  w2.resolve();
  await flushMicrotasks();
  assert.deepEqual(order, ['start:W1', 'end:W1', 'start:W2', 'end:W2', 'start:R1', 'start:R2']);
  assert.equal(scheduler.getActiveCount(), 2);
  assert.equal(scheduler.getPendingCount(), 1);

  r1.resolve();
  r2.resolve();
  await flushMicrotasks();
  assert.equal(scheduler.getActiveCount(), 1);
  assert.equal(scheduler.getPendingCount(), 0);
  assert.equal(order[order.length - 1], 'start:W3');

  w3.resolve();
  await Promise.all([p1, p2, p3, p4, p5]);
  assert.equal(maxActiveDuringWrite, 1);
  assert.equal(scheduler.getActiveCount(), 0);
  assert.equal(scheduler.getPendingCount(), 0);
});

test('error resilience: async rejection in read or write never blocks or corrupts subsequent tasks', async () => {
  const scheduler = new ToolExecBarrierScheduler(4);
  const rOkGate = createDeferred<string>();
  const rFailGate = createDeferred<string>();
  const wFailGate = createDeferred<string>();
  const rAfterGate = createDeferred<string>();
  const wAfterGate = createDeferred<string>();

  const pROk = scheduler.enqueue({ readOnly: true, task: () => rOkGate.promise });
  const pRFail = scheduler.enqueue({ readOnly: true, task: () => rFailGate.promise });
  const pWFail = scheduler.enqueue({ readOnly: false, task: () => wFailGate.promise });
  const pRAfter = scheduler.enqueue({ readOnly: true, task: () => rAfterGate.promise });
  const pWAfter = scheduler.enqueue({ readOnly: false, task: () => wAfterGate.promise });

  rFailGate.reject(new Error('read-boom'));
  await assert.rejects(pRFail, /read-boom/);

  // Sibling read still running, write barrier still waiting.
  assert.equal(scheduler.getActiveCount(), 1);
  assert.equal(scheduler.getPendingCount(), 3);

  rOkGate.resolve('read-ok');
  assert.equal(await pROk, 'read-ok');

  // Failing write barrier should run now, then reject and still release following tasks.
  assert.equal(scheduler.getActiveCount(), 1);
  assert.equal(scheduler.getPendingCount(), 2);

  wFailGate.reject(new Error('write-boom'));
  await assert.rejects(pWFail, /write-boom/);

  // Read after failed write must now be active.
  assert.equal(scheduler.getActiveCount(), 1);
  assert.equal(scheduler.getPendingCount(), 1);

  rAfterGate.resolve('after-read-ok');
  assert.equal(await pRAfter, 'after-read-ok');

  wAfterGate.resolve('after-write-ok');
  assert.equal(await pWAfter, 'after-write-ok');

  assert.equal(scheduler.getActiveCount(), 0);
  assert.equal(scheduler.getPendingCount(), 0);
});

test('error resilience: synchronous throw in read or write task rejects promise without stalling queue', async () => {
  const scheduler = new ToolExecBarrierScheduler(2);

  const pSyncRead = scheduler.enqueue({
    readOnly: true,
    task: () => {
      throw new Error('sync-read-throw');
    },
  });
  const pSyncWrite = scheduler.enqueue({
    readOnly: false,
    task: () => {
      throw new Error('sync-write-throw');
    },
  });
  const pHealthy = scheduler.enqueue({
    readOnly: true,
    task: async () => 'healthy-after-sync-throws',
  });

  await assert.rejects(pSyncRead, /sync-read-throw/);
  await assert.rejects(pSyncWrite, /sync-write-throw/);
  assert.equal(await pHealthy, 'healthy-after-sync-throws');
  assert.equal(scheduler.getActiveCount(), 0);
  assert.equal(scheduler.getPendingCount(), 0);
});

test('re-entrant enqueue inside a running task preserves barrier ordering and zero-lag idle counts', async () => {
  const scheduler = new ToolExecBarrierScheduler(4);
  const events: string[] = [];
  let nestedPromise!: Promise<string>;

  const outerPromise = scheduler.enqueue({
    readOnly: false,
    task: async () => {
      events.push('outer:start');
      nestedPromise = scheduler.enqueue({
        readOnly: true,
        task: async () => {
          events.push('nested:run');
          return 'nested-ok';
        },
      });
      await flushMicrotasks();
      assert.deepEqual(events, ['outer:start'], 'nested read must wait for enclosing exclusive write');
      events.push('outer:end');
      return 'outer-ok';
    },
  });

  assert.equal(await outerPromise, 'outer-ok');
  assert.equal(await nestedPromise, 'nested-ok');
  assert.deepEqual(events, ['outer:start', 'outer:end', 'nested:run']);
  // Immediately after last await settles, counts must already be zero.
  assert.equal(scheduler.getActiveCount(), 0);
  assert.equal(scheduler.getPendingCount(), 0);
});

test('speculateRead and consumeSpeculative return hit immediately and consume one-shot', async () => {
  const scheduler = new ToolExecBarrierScheduler();
  let calls = 0;

  const p = scheduler.speculateRead('read:src/a.ts', async () => {
    calls += 1;
    return { content: 'hello-world' };
  });

  // Let speculative read settle before card renders.
  const preValue = await p;
  assert.deepEqual(preValue, { content: 'hello-world' });
  assert.equal(calls, 1);
  assert.equal(scheduler.getSpeculativeCount(), 1);

  // First consume returns the already-resolved promise.
  const hit = scheduler.consumeSpeculative<{ content: string }>('read:src/a.ts');
  assert.ok(hit !== null);
  assert.equal(hit, p);
  assert.deepEqual(await hit, { content: 'hello-world' });
  assert.equal(calls, 1);

  // Second consume is a miss (one-shot semantics).
  assert.equal(scheduler.consumeSpeculative('read:src/a.ts'), null);
  assert.equal(scheduler.consumeSpeculative('read:missing.ts'), null);
});

test('speculateRead deduplicates concurrent/repeated keys without re-running task', async () => {
  const scheduler = new ToolExecBarrierScheduler();
  const gate = createDeferred<string>();
  let executions = 0;

  const p1 = scheduler.speculateRead('dedupe:key', () => {
    executions += 1;
    return gate.promise;
  });
  const p2 = scheduler.speculateRead('dedupe:key', () => {
    executions += 1;
    return Promise.resolve('should-not-run');
  });

  assert.equal(p1, p2);
  assert.equal(executions, 1);
  assert.equal(scheduler.getActiveCount(), 1);

  const consumed = scheduler.consumeSpeculative<string>('dedupe:key');
  assert.equal(consumed, p1);
  gate.resolve('shared-result');
  assert.equal(await consumed, 'shared-result');
  assert.equal(executions, 1);
  assert.equal(scheduler.getActiveCount(), 0);
});

test('speculateRead enforces 30s default TTL and 64-entry capacity bound', async () => {
  let fakeNow = 1_000_000;
  const scheduler = new ToolExecBarrierScheduler({ now: () => fakeNow });

  await scheduler.speculateRead('ttl:key', async () => 'fresh');
  // Just before 30s TTL: still valid.
  fakeNow += 29_999;
  assert.equal(scheduler.getSpeculativeCount(), 1);

  // At 30s TTL: expired and evicted.
  fakeNow += 1;
  assert.equal(scheduler.consumeSpeculative('ttl:key'), null);
  assert.equal(scheduler.getSpeculativeCount(), 0);

  // Subsequent speculateRead for expired key runs fresh.
  let rerunCount = 0;
  await scheduler.speculateRead('ttl:key', async () => {
    rerunCount += 1;
    return 'refreshed';
  });
  assert.equal(rerunCount, 1);
  assert.equal(await scheduler.consumeSpeculative<string>('ttl:key'), 'refreshed');

  // Capacity bound: inserting 70 entries retains only the newest 64.
  for (let i = 0; i < 70; i++) {
    await scheduler.speculateRead(`cap:${i}`, async () => i);
  }
  assert.equal(scheduler.getSpeculativeCount(), 64);
  assert.equal(scheduler.consumeSpeculative('cap:0'), null);
  assert.equal(scheduler.consumeSpeculative('cap:5'), null);
  assert.equal(await scheduler.consumeSpeculative<number>('cap:6'), 6);
  assert.equal(await scheduler.consumeSpeculative<number>('cap:69'), 69);
});

test('speculateRead error isolation: async rejection and sync throw evict key without stalling peers', async () => {
  const scheduler = new ToolExecBarrierScheduler();
  const healthyGate = createDeferred<string>();

  const pAsyncFail = scheduler.speculateRead('fail:async', async () => {
    throw new Error('speculative-async-boom');
  });
  const pSyncFail = scheduler.speculateRead('fail:sync', () => {
    throw new Error('speculative-sync-boom');
  });
  const pHealthy = scheduler.speculateRead('healthy:peer', () => healthyGate.promise);

  await assert.rejects(pAsyncFail, /speculative-async-boom/);
  await assert.rejects(pSyncFail, /speculative-sync-boom/);
  await flushMicrotasks();

  // Failed speculative keys are automatically evicted so consume returns null and retry runs cleanly.
  assert.equal(scheduler.consumeSpeculative('fail:async'), null);
  assert.equal(scheduler.consumeSpeculative('fail:sync'), null);

  let retried = 0;
  await scheduler.speculateRead('fail:async', async () => {
    retried += 1;
    return 'recovered';
  });
  assert.equal(retried, 1);
  assert.equal(await scheduler.consumeSpeculative<string>('fail:async'), 'recovered');

  healthyGate.resolve('peer-ok');
  assert.equal(await scheduler.consumeSpeculative<string>('healthy:peer'), 'peer-ok');
  assert.equal(scheduler.getActiveCount(), 0);
  assert.equal(scheduler.getPendingCount(), 0);
});

test('write barrier invalidates pre-write speculative entries and module-level helpers work', async () => {
  const scheduler = new ToolExecBarrierScheduler();
  await scheduler.speculateRead('pre-write', async () => 'stale-v1');
  assert.equal(scheduler.getSpeculativeCount(), 1);

  await scheduler.enqueue({
    readOnly: false,
    task: async () => 'wrote-v2',
  });
  assert.equal(scheduler.consumeSpeculative('pre-write'), null);

  // Module-level speculateRead / consumeSpeculative exports
  const uniqueKey = `standalone:${Date.now()}:${Math.random()}`;
  let standaloneRuns = 0;
  const p1 = speculateRead(uniqueKey, async () => {
    standaloneRuns += 1;
    return 42;
  });
  const p2 = speculateRead(uniqueKey, async () => {
    standaloneRuns += 1;
    return 99;
  });
  assert.equal(p1, p2);
  const consumed = consumeSpeculative<number>(uniqueKey);
  assert.equal(consumed, p1);
  assert.equal(await consumed, 42);
  assert.equal(standaloneRuns, 1);
  assert.equal(consumeSpeculative(uniqueKey), null);
});

test('keyed writes on distinct resources (browser:101 vs browser:102, term:a vs term:b) run truly in parallel', async () => {
  const scheduler = new ToolExecBarrierScheduler();
  const g101 = createDeferred<string>();
  const g102 = createDeferred<string>();
  const gTermA = createDeferred<string>();
  const gTermB = createDeferred<string>();
  const started: string[] = [];
  let maxObservedActive = 0;

  const enqueueKeyed = (label: string, resourceKey: string, gate: Deferred<string>) =>
    scheduler.enqueue({
      readOnly: false,
      resourceKey,
      task: async () => {
        started.push(label);
        maxObservedActive = Math.max(maxObservedActive, scheduler.getActiveCount());
        return gate.promise;
      },
    });

  const p101 = enqueueKeyed('b101', 'browser:101', g101);
  const p102 = enqueueKeyed('b102', 'browser:102', g102);
  const pTermA = enqueueKeyed('termA', 'term:a', gTermA);
  const pTermB = enqueueKeyed('termB', 'term:b', gTermB);

  // All 4 distinct-resource writes must execute concurrently before any resolves.
  assert.deepEqual(started, ['b101', 'b102', 'termA', 'termB']);
  assert.equal(maxObservedActive, 4);
  assert.equal(scheduler.getActiveCount(), 4);
  assert.equal(scheduler.getPendingCount(), 0);

  g102.resolve('ok-102');
  gTermB.resolve('ok-termB');
  g101.resolve('ok-101');
  gTermA.resolve('ok-termA');

  assert.deepEqual(await Promise.all([p101, p102, pTermA, pTermB]), [
    'ok-101',
    'ok-102',
    'ok-termA',
    'ok-termB',
  ]);
  assert.equal(scheduler.getActiveCount(), 0);
  assert.equal(scheduler.getPendingCount(), 0);
});

test('two writes sharing browser:101 serialize strictly while browser:102 runs concurrently', async () => {
  const scheduler = new ToolExecBarrierScheduler();
  const events: string[] = [];
  const g101a = createDeferred<string>();
  const g101b = createDeferred<string>();
  const g102a = createDeferred<string>();
  const g102b = createDeferred<string>();

  const runWrite = (label: string, resourceKey: string, gate: Deferred<string>) =>
    scheduler.enqueue({
      readOnly: false,
      resourceKey,
      task: async () => {
        events.push(`start:${label}`);
        const value = await gate.promise;
        events.push(`end:${label}`);
        return value;
      },
    });

  const p101a = runWrite('101a', 'browser:101', g101a);
  const p101b = runWrite('101b', 'browser:101', g101b);
  const p102a = runWrite('102a', 'browser:102', g102a);
  const p102b = runWrite('102b', 'browser:102', g102b);

  // 101a and 102a start in parallel; 101b and 102b must wait on their own resource keys.
  assert.deepEqual(events, ['start:101a', 'start:102a']);
  assert.equal(scheduler.getActiveCount(), 2);
  assert.equal(scheduler.getPendingCount(), 2);

  // Finishing 102a starts 102b immediately even while 101a is still running.
  g102a.resolve('r102a');
  await flushMicrotasks();
  assert.deepEqual(events, ['start:101a', 'start:102a', 'end:102a', 'start:102b']);
  assert.equal(scheduler.getActiveCount(), 2);
  assert.equal(scheduler.getPendingCount(), 1);

  // Finishing 101a starts 101b.
  g101a.resolve('r101a');
  await flushMicrotasks();
  assert.ok(events.indexOf('end:101a') < events.indexOf('start:101b'));
  assert.equal(scheduler.getActiveCount(), 2);
  assert.equal(scheduler.getPendingCount(), 0);

  g101b.resolve('r101b');
  g102b.resolve('r102b');
  assert.deepEqual(await Promise.all([p101a, p101b, p102a, p102b]), ['r101a', 'r101b', 'r102a', 'r102b']);
  assert.equal(scheduler.getActiveCount(), 0);
  assert.equal(scheduler.getPendingCount(), 0);
});

test('keyed reads serialize around matching resourceKey writes while unrelated reads/writes run concurrently', async () => {
  const scheduler = new ToolExecBarrierScheduler();
  const events: string[] = [];
  const gR1 = createDeferred<void>();
  const gW1 = createDeferred<void>();
  const gR2 = createDeferred<void>();
  const gR102 = createDeferred<void>();
  const gRUnkeyed = createDeferred<void>();

  const run = (label: string, readOnly: boolean, resourceKey: string | undefined, gate: Deferred<void>) =>
    scheduler.enqueue({
      readOnly,
      resourceKey,
      task: async () => {
        events.push(`start:${label}`);
        await gate.promise;
        events.push(`end:${label}`);
      },
    });

  const pR1 = run('R1:101', true, 'browser:101', gR1);
  const pW1 = run('W1:101', false, 'browser:101', gW1);
  const pR2 = run('R2:101', true, 'browser:101', gR2);
  const pR102 = run('R:102', true, 'browser:102', gR102);
  const pRUnkeyed = run('R:global', true, undefined, gRUnkeyed);

  // R1:101, R:102, and unkeyed R:global start concurrently; W1:101 and R2:101 wait for R1:101.
  assert.deepEqual(events, ['start:R1:101', 'start:R:102', 'start:R:global']);
  assert.equal(scheduler.getActiveCount(), 3);
  assert.equal(scheduler.getPendingCount(), 2);

  // Finishing R1:101 releases W1:101 immediately (even while R:102 and R:global are still active),
  // while R2:101 still waits behind W1:101.
  gR1.resolve();
  await flushMicrotasks();
  assert.ok(events.includes('start:W1:101'));
  assert.ok(!events.includes('start:R2:101'));
  assert.equal(scheduler.getActiveCount(), 3);
  assert.equal(scheduler.getPendingCount(), 1);

  // Finishing W1:101 releases R2:101.
  gW1.resolve();
  await flushMicrotasks();
  assert.ok(events.indexOf('end:W1:101') < events.indexOf('start:R2:101'));
  assert.equal(scheduler.getActiveCount(), 3);
  assert.equal(scheduler.getPendingCount(), 0);

  gR2.resolve();
  gR102.resolve();
  gRUnkeyed.resolve();
  await Promise.all([pR1, pW1, pR2, pR102, pRUnkeyed]);
  assert.equal(scheduler.getActiveCount(), 0);
  assert.equal(scheduler.getPendingCount(), 0);
});

test('unkeyed global write barrier waits for keyed writes and blocks subsequent keyed writes until done', async () => {
  const scheduler = new ToolExecBarrierScheduler();
  const events: string[] = [];
  const g101 = createDeferred<void>();
  const g102 = createDeferred<void>();
  const gGlobal = createDeferred<void>();
  const g103 = createDeferred<void>();
  const g104 = createDeferred<void>();

  let activeDuringGlobal = 0;

  const p101 = scheduler.enqueue({
    readOnly: false,
    resourceKey: 'browser:101',
    task: async () => {
      events.push('start:101');
      await g101.promise;
      events.push('end:101');
    },
  });
  const p102 = scheduler.enqueue({
    readOnly: false,
    resourceKey: 'browser:102',
    task: async () => {
      events.push('start:102');
      await g102.promise;
      events.push('end:102');
    },
  });
  const pGlobal = scheduler.enqueue({
    readOnly: false,
    task: async () => {
      events.push('start:global');
      activeDuringGlobal = scheduler.getActiveCount();
      await gGlobal.promise;
      events.push('end:global');
    },
  });
  const p103 = scheduler.enqueue({
    readOnly: false,
    resourceKey: 'browser:103',
    task: async () => {
      events.push('start:103');
      await g103.promise;
      events.push('end:103');
    },
  });
  const p104 = scheduler.enqueue({
    readOnly: false,
    resourceKey: 'browser:104',
    task: async () => {
      events.push('start:104');
      await g104.promise;
      events.push('end:104');
    },
  });

  // 101 and 102 run concurrently; global barrier + 103 + 104 must wait.
  assert.deepEqual(events, ['start:101', 'start:102']);
  assert.equal(scheduler.getActiveCount(), 2);
  assert.equal(scheduler.getPendingCount(), 3);

  g101.resolve();
  await flushMicrotasks();
  assert.ok(!events.includes('start:global'));
  assert.ok(!events.includes('start:103'));

  g102.resolve();
  await flushMicrotasks();
  assert.ok(events.includes('start:global'));
  assert.equal(activeDuringGlobal, 1);
  assert.ok(!events.includes('start:103'));
  assert.ok(!events.includes('start:104'));

  // Releasing global barrier launches 103 and 104 concurrently.
  gGlobal.resolve();
  await flushMicrotasks();
  assert.ok(events.includes('start:103'));
  assert.ok(events.includes('start:104'));
  assert.equal(scheduler.getActiveCount(), 2);
  assert.equal(scheduler.getPendingCount(), 0);

  g103.resolve();
  g104.resolve();
  await Promise.all([p101, p102, pGlobal, p103, p104]);
  assert.equal(scheduler.getActiveCount(), 0);
  assert.equal(scheduler.getPendingCount(), 0);
});

test('keyed write error resilience: async rejection and sync throw release resourceKey cleanly', async () => {
  const scheduler = new ToolExecBarrierScheduler();

  const pSyncThrow = scheduler.enqueue({
    readOnly: false,
    resourceKey: 'browser:101',
    task: () => {
      throw new Error('sync-keyed-boom');
    },
  });
  const pAsyncFail = scheduler.enqueue({
    readOnly: false,
    resourceKey: 'browser:101',
    task: async () => {
      throw new Error('async-keyed-boom');
    },
  });
  const pRecover = scheduler.enqueue({
    readOnly: false,
    resourceKey: 'browser:101',
    task: async () => 'recovered-101',
  });

  await assert.rejects(pSyncThrow, /sync-keyed-boom/);
  await assert.rejects(pAsyncFail, /async-keyed-boom/);
  assert.equal(await pRecover, 'recovered-101');
  assert.equal(scheduler.getActiveCount(), 0);
  assert.equal(scheduler.getPendingCount(), 0);
});

test('deriveToolResourceKey maps browser, terminal, swarm, and workspace tools accurately', () => {
  // Browser tab-scoped mutating tools
  assert.equal(deriveToolResourceKey('browser_interact_tab', { tabId: 101 }), 'browser:101');
  assert.equal(deriveToolResourceKey('browser_navigate', { tabId: 102, url: 'https://example.com' }), 'browser:102');
  assert.equal(deriveToolResourceKey('browser_focus_tab', { tabId: '303' }), 'browser:303');
  assert.equal(deriveToolResourceKey('browser_close_tab', { tabId: 0 }), 'browser:0');
  assert.equal(deriveToolResourceKey('browser_navigate', { tabId: 'not-a-number' }), undefined);
  assert.equal(deriveToolResourceKey('browser_navigate', {}), undefined);

  // Browser tab-scoped read tools share the tab key so reads wait on writes to the same tab
  assert.equal(deriveToolResourceKey('browser_read_tab', { tabId: 101 }), 'browser:101');
  assert.equal(deriveToolResourceKey('browser_snapshot_tab', { tabId: 101 }), 'browser:101');

  // Parallel browser pool tools get distinct keys so multi-tab opens / parallel runs run concurrently
  assert.equal(deriveToolResourceKey('browser_open_tab', { url: 'https://a.com' }, 'call-1'), 'browser:pool:call-1');
  assert.equal(deriveToolResourceKey('browser_parallel_run', { tasks: [] }, 'call-2'), 'browser:pool:call-2');
  const openAutoA = deriveToolResourceKey('browser_open_tab', { url: 'https://a.com' });
  const openAutoB = deriveToolResourceKey('browser_open_tab', { url: 'https://b.com' });
  assert.ok(openAutoA && openAutoA.startsWith('browser:pool:'));
  assert.ok(openAutoB && openAutoB.startsWith('browser:pool:'));
  assert.notEqual(openAutoA, openAutoB);

  // Terminal-scoped tools
  assert.equal(deriveToolResourceKey('terminal_run', { terminalId: 'term-1', command: 'ls' }), 'terminal:term-1');
  assert.equal(deriveToolResourceKey('terminal_send_input', { terminalId: 'term-2', text: 'y\n' }), 'terminal:term-2');
  assert.equal(deriveToolResourceKey('terminal_close', { terminalId: 'term-3' }), 'terminal:term-3');
  assert.equal(deriveToolResourceKey('terminal_read_output', { terminalId: 'term-1' }), 'terminal:term-1');
  assert.equal(deriveToolResourceKey('terminal_run', { command: 'ls' }), undefined);

  // Swarm tools
  assert.equal(deriveToolResourceKey('swarm_spawn_workers', {}), 'swarm:swarm_spawn_workers');
  assert.equal(deriveToolResourceKey('swarm_post', { text: 'hi' }), 'swarm:swarm_post');
  assert.equal(deriveToolResourceKey('swarm_cli_spawn', {}), 'swarm:swarm_cli_spawn');

  // Workspace file edits and unknown tools remain global barriers (undefined)
  assert.equal(deriveToolResourceKey('repo_write_file', { path: 'a.ts' }), undefined);
  assert.equal(deriveToolResourceKey('repo_patch_file', { path: 'a.ts' }), undefined);
  assert.equal(deriveToolResourceKey('repo_delete', { path: 'a.ts' }), undefined);
  assert.equal(deriveToolResourceKey('repo_run_command', { command: 'npm test' }), undefined);
  assert.equal(deriveToolResourceKey('', {}), undefined);
});
