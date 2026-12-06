// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import { GeminiAdapter } from '@src/plugins/adapters/gemini.adapter';
import { inputChips } from '@src/services/input-chips';
import { automationService } from '@src/services/automation.service';
import {
  createStalledIndicator,
  startStalledStreamDetection,
  stopStalledStreamDetection,
} from '@src/render_prescript/src/observer/stalledStreamHandler';
import {
  monitorNode,
  abruptlyEndedStreams,
  completedStreams,
  streamingObservers,
  streamingLastUpdated,
} from '@src/render_prescript/src/observer/streamObserver';
import { checkForUnprocessedFunctionCalls, startDirectMonitoring, stopDirectMonitoring } from '@src/render_prescript/src/observer/mutationObserver';
import { useUIStore } from '@src/stores/ui.store';
import { useToolStore } from '@src/stores/tool.store';
import { useAdapterStore } from '@src/stores/adapter.store';
import { generateInstructionReminder } from '@src/components/sidebar/Instructions/instructionGeneratorCompact';
import { renderFunctionCall, renderedFunctionBlocks, processedElements, performanceCleanup } from '@src/render_prescript/src/renderer/functionBlock';
import { renderFunctionResult } from '@src/render_prescript/src/renderer/functionResult';
import { forceThemeRedetection } from '@src/render_prescript/src/utils/themeDetector';
import { styles as functionBlockStyles } from '@src/render_prescript/src/renderer/styles';
import { initializeGeminiTurnGate, notifyGeminiSubmission, resetGeminiTurnGateForTests } from '@src/render_prescript/src/provenance/geminiTurnGate';
import { getPreviousExecution, generateContentSignature } from '@src/render_prescript/src/mcpexecute/storage';

declare global {
  interface Window {
    __setMockHost: (h: string) => void;
    __setMockPath: (p: string) => void;
    __testResults?: Array<{ name: string; pass: boolean; error?: string }>;
    __testsDone?: boolean;
  }
}

const results: Array<{ name: string; pass: boolean; error?: string }> = [];
const assert = (cond: unknown, msg: string): void => {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
};
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const waitFor = async (cond: () => boolean, ms: number, message: string): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() >= deadline) throw new Error(message);
    await sleep(50);
  }
};

// --- Theme contrast helpers -------------------------------------------------
const ensureCardStyles = (): void => {
  if (document.getElementById('mcp-test-card-styles')) return;
  const style = document.createElement('style');
  style.id = 'mcp-test-card-styles';
  style.textContent = functionBlockStyles;
  document.head.appendChild(style);
};

const brightnessOf = (color: string): number => {
  const match = color.match(/rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/i);
  if (!match) throw new Error(`Unparseable color: ${color}`);
  return (Number(match[1]) * 299 + Number(match[2]) * 587 + Number(match[3]) * 114) / 1000;
};

const setPageBackground = (background: string, textColor: string): void => {
  document.documentElement.style.background = background;
  document.body.style.background = background;
  document.body.style.color = textColor;
  forceThemeRedetection();
};

const resetPageBackground = (): void => {
  document.documentElement.style.background = '';
  document.body.style.background = '';
  document.body.style.color = '';
  forceThemeRedetection();
};


function mountGeminiDom(sendLabel = 'Send message') {
  document.body.innerHTML = '';
  const container = document.createElement('div');
  container.className = 'input-area-container';
  const inputArea = document.createElement('div');
  inputArea.className = 'input-area';
  const editor = document.createElement('div');
  editor.className = 'ql-editor textarea new-input-ui';
  editor.setAttribute('contenteditable', 'true');
  Object.assign(editor.style, { width: '300px', height: '40px', display: 'block' });

  const btn = document.createElement('button');
  btn.type = 'button';
  Object.assign(btn.style, { width: '36px', height: '36px', display: 'inline-block' });

  const sentMessages: string[] = [];
  let stopMode = false;

  const syncBtn = () => {
    if (stopMode) {
      btn.className = 'stop-button';
      btn.setAttribute('aria-label', 'Stop generating');
      btn.removeAttribute('disabled');
      btn.removeAttribute('aria-disabled');
    } else {
      btn.className = 'send-button';
      btn.setAttribute('aria-label', sendLabel);
      if ((editor.textContent || '').trim()) {
        btn.disabled = false;
        btn.removeAttribute('aria-disabled');
      } else {
        btn.disabled = true;
        btn.setAttribute('aria-disabled', 'true');
      }
    }
  };

  editor.addEventListener('input', syncBtn);
  btn.addEventListener('click', () => {
    if (stopMode || btn.disabled) return;
    sentMessages.push(editor.textContent || '');
    editor.textContent = '';
    syncBtn();
  });

  syncBtn();
  inputArea.append(editor, btn);
  container.appendChild(inputArea);
  document.body.appendChild(container);

  return {
    editor,
    btn,
    sentMessages,
    setStop: (s: boolean) => {
      stopMode = s;
      syncBtn();
    },
  };
}

function setupGeminiAdapter(): GeminiAdapter {
  const adapter = new GeminiAdapter();
  const noop = () => {};
  (adapter as any).context = {
    logger: { debug: noop, info: noop, warn: noop, error: noop },
    eventBus: { emit: noop, on: noop, off: noop },
    stores: { ui: useUIStore.getState(), tool: useToolStore.getState() },
  };
  useUIStore.setState(state => ({
    ...state,
    preferences: {
      ...state.preferences,
      autoExecute: true,
      autoInsert: true,
      autoSubmit: true,
      autoDiscovery: true,
      autoExecuteDelay: 0,
      autoInsertDelay: 0,
      autoSubmitDelay: 0,
    },
  }));
  useToolStore.setState(state => ({
    ...state,
    availableTools: [{ name: 'run_shell', description: 'Run shell', schema: '{}' }],
    enabledTools: new Set(['run_shell']),
  }));
  useAdapterStore.setState(state => ({
    ...state,
    activeAdapterName: adapter.name,
    lastAdapterError: null,
    getActiveAdapter: () => ({
      plugin: adapter,
      instance: adapter,
      status: 'active',
    }),
  }) as any);
  return adapter;
}

async function runTest(name: string, fn: () => Promise<void>) {
  try {
    localStorage.clear();
    performanceCleanup.clearAllCaches();
    (window as any).__mcpExecPending = 0;
    (window as any).__mcpAutoExecScheduled = 0;
    renderedFunctionBlocks.clear();
    inputChips.teardown();
    automationService.cleanup();
    stopDirectMonitoring();
    stopStalledStreamDetection();
    abruptlyEndedStreams.clear();
    completedStreams.clear();
    streamingObservers.forEach(o => o.disconnect());
    streamingObservers.clear();
    streamingLastUpdated.clear();
    resetGeminiTurnGateForTests();
    await fn();
    results.push({ name, pass: true });
  } catch (err: any) {
    results.push({ name, pass: false, error: err?.stack || String(err) });
  } finally {
    delete (window as any).mcpClient;
    delete (window as any).__mcpAutomationState;
    performanceCleanup.clearAllCaches();
    (window as any).__mcpExecPending = 0;
    (window as any).__mcpAutoExecScheduled = 0;
    inputChips.teardown();
    automationService.cleanup();
    stopDirectMonitoring();
    stopStalledStreamDetection();
    resetGeminiTurnGateForTests();
  }
}

async function main() {
  window.__setMockHost('gemini.google.com');

  // Test 1: Stop control visible before flush -> waits cleanly without flushing until Stop clears, then clicks Chinese 发送提示 / 提交
  await runTest('Gemini submitForm waits for Stop to clear before flushing chips and clicks Chinese send label', async () => {
    for (const label of ['发送提示', '提交']) {
      inputChips.teardown();
      window.__setMockPath('/app/chat-stop-wait');
      const page = mountGeminiDom(label);
      const adapter = setupGeminiAdapter();

      await adapter.insertText('<function_result call_id="30">\nERROR: exit 1\n</function_result>', { source: 'tool-result' });
      page.setStop(true);

      setTimeout(() => page.setStop(false), 350);
      const sent = await adapter.submitForm();
      assert(sent === true, `Expected submitForm to succeed after Stop cleared (${label})`);
      assert(page.sentMessages.length === 1, `Expected 1 sent message (${label}), got ${page.sentMessages.length}`);
      assert(page.sentMessages[0].includes('call_id="30"'), 'Sent message should include flushed tool result');
    }
  });

  // Test 2: Aborts cleanly without sending or prematurely flushing chips if user edits or navigates while waiting on Stop
  await runTest('Gemini submitForm aborts cleanly on user edit or navigation while waiting on Stop', async () => {
    {
      window.__setMockPath('/app/chat-edit-abort');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      page.editor.textContent = 'initial';
      page.setStop(true);

      setTimeout(() => {
        page.editor.textContent = 'user typed something else';
        page.setStop(false);
      }, 200);
      const sent = await adapter.submitForm();
      assert(sent === false, 'Expected submitForm to abort on user edit while waiting on Stop');
      assert(page.sentMessages.length === 0, 'Edited draft must not be sent');
    }
    {
      window.__setMockPath('/app/chat-nav-1');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      await adapter.insertText('<function_result call_id="31">\nok\n</function_result>', { source: 'tool-result' });
      page.setStop(true);

      setTimeout(() => {
        window.__setMockPath('/app/chat-nav-2');
        page.setStop(false);
      }, 200);
      const sent = await adapter.submitForm();
      assert(sent === false, 'Expected submitForm to abort on navigation while waiting on Stop');
      assert(page.sentMessages.length === 0, 'Must not send into a different conversation');
      assert(!(page.editor.textContent || '').includes('call_id="31"'), 'Chip must not be prematurely flushed into editor before Stop clears');
    }
  });

  // Test 3: Quill whitespace / blank-line normalization after insertText does not abort submission
  await runTest('Gemini submitForm survives Quill whitespace normalization after insertText', async () => {
    window.__setMockPath('/app/chat-quill-ws');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    await adapter.insertText('<function_result call_id="32">\nLine A\n\nLine B\n</function_result>', { source: 'tool-result' });

    page.editor.addEventListener('input', () => {
      setTimeout(() => {
        page.editor.textContent = (page.editor.textContent || '').replace(/\n+/g, '  ');
      }, 60);
    }, { once: true });

    const sent = await adapter.submitForm();
    assert(sent === true, 'Expected submitForm to tolerate Quill whitespace normalization');
    assert(page.sentMessages.length === 1, 'Expected 1 sent message');
  });

  // Test 4: Post-flush transient Stop control waits until deadline instead of aborting on first tick
  await runTest('Gemini submitForm waits out transient post-flush Stop control and Quill normalization', async () => {
    window.__setMockPath('/app/chat-post-flush-stop');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    await adapter.insertText('<function_result call_id="33">\nResult body\n</function_result>', { source: 'tool-result' });

    page.editor.addEventListener('input', () => {
      page.setStop(true);
      page.editor.textContent = (page.editor.textContent || '').replace(/\n+/g, ' ');
      setTimeout(() => page.setStop(false), 250);
    }, { once: true });

    const sent = await adapter.submitForm();
    assert(sent === true, 'Expected submitForm to wait out post-flush transient Stop');
    assert(page.sentMessages.length === 1, 'Expected 1 sent message');
    assert(page.sentMessages[0].includes('Result body'), 'Message body preserved');
  });

  // Test 5: createStalledIndicator removes .spinner and streamObserver detects stalled -s1 multi-call segment
  await runTest('Truncated multi-call segment -s1 triggers stream-abruptly-ended and removes .spinner', async () => {
    document.body.innerHTML = '';
    startStalledStreamDetection();

    const pre = document.createElement('pre');
    pre.setAttribute('data-block-id', 'block-multi');
    pre.textContent = [
      '{"type":"function_call_start","name":"tool_a","call_id":1}',
      '{"type":"function_call_end","call_id":1}',
      '{"type":"function_call_start","name":"run_shell","call_id":2}',
      '{"type":"parameter","key":"command","value":"broken...',
    ].join('\n');

    const card0 = document.createElement('div');
    card0.className = 'function-block function-complete';
    card0.setAttribute('data-block-id', 'block-multi');

    const card1 = document.createElement('div');
    card1.className = 'function-block function-loading';
    card1.setAttribute('data-block-id', 'block-multi-s1');
    const spinner = document.createElement('div');
    spinner.className = 'spinner';
    card1.appendChild(spinner);

    document.body.append(card0, card1, pre);
    monitorNode(pre, 'block-multi');

    await sleep(3500);

    assert(!card1.classList.contains('function-loading'), 'card1 should lose function-loading class');
    assert(card1.classList.contains('function-stalled'), 'card1 should gain function-stalled class');
    assert(card1.querySelector('.spinner') === null, 'card1 .spinner node must be removed');
    assert(card1.querySelector('.stalled-indicator') !== null, 'card1 should show stalled indicator');

    const manualCard = document.createElement('div');
    manualCard.className = 'function-block function-loading';
    manualCard.innerHTML = '<div class="spinner"></div>';
    createStalledIndicator('block-manual', manualCard, true);
    assert(manualCard.querySelector('.spinner') === null, 'createStalledIndicator must remove .spinner');
    assert(manualCard.classList.contains('function-stalled'), 'createStalledIndicator must add function-stalled');
  });

  // Test 5b: A live call that pauses and later resumes must clear its own warning and keep the
  // existing single execution / delivery counts. The real doc observer starts the monitoring.
  await runTest('Live single-call stream warns once while paused and clears the warning after it closes', async () => {
    window.__setMockPath('/app/fg-stale-warning-live');
    const page = mountGeminiDom();
    setupGeminiAdapter();
    useToolStore.setState(state => ({
      ...state,
      availableTools: [{ name: 'webcodex.run_shell', description: 'Run shell', schema: '{}' }],
      enabledTools: new Set(['webcodex.run_shell']),
    }));
    initializeGeminiTurnGate();
    await automationService.initialize();
    startDirectMonitoring();

    const calls: string[] = [];
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (_name: string, args: any) => {
        calls.push(String(args?.command ?? ''));
        return `ok:${String(args?.command ?? '')}`;
      },
    };

    page.editor.textContent = 'Run streaming call';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));

    const uq = document.createElement('user-query');
    uq.textContent = 'Run streaming call';
    const mr = document.createElement('model-response');
    mr.id = 'resp-stream-warning';
    const pre = document.createElement('pre');
    const openLines = [
      JSON.stringify({ type: 'function_call_start', name: 'webcodex.run_shell', call_id: 1 }),
      JSON.stringify({ type: 'parameter', key: 'project', value: '~p1' }),
      JSON.stringify({ type: 'parameter', key: 'command', value: 'streaming-marker' }),
    ];
    pre.textContent = openLines.join('\n');
    mr.appendChild(pre);
    document.body.append(uq, mr);

    const card = (): HTMLElement | null => mr.querySelector<HTMLElement>('.function-block');
    await waitFor(
      () => !!card()?.querySelector('.abruptly-ended-indicator'),
      9000,
      'no abrupt warning appeared while the call stayed open',
    );
    assert(
      card()!.querySelectorAll('.abruptly-ended-indicator').length === 1,
      'exactly one warning must be shown for the paused call',
    );
    assert(card()!.classList.contains('function-stalled'), 'paused card must switch to the stalled state');
    assert(card()!.querySelector('.spinner') === null, 'paused card must not keep spinning');
    assert(calls.length === 0, 'an unclosed call must not execute yet');

    pre.textContent = openLines.concat(JSON.stringify({ type: 'function_call_end', call_id: 1 })).join('\n');
    await waitFor(
      () => !!card()?.classList.contains('function-complete'),
      5000,
      'card did not complete after the closing line arrived',
    );
    assert(
      card()!.querySelector('.stalled-indicator') === null,
      'call_id=1 is complete but the abrupt warning is still visible',
    );
    assert(!card()!.classList.contains('function-stalled'), 'stalled styling must be removed on completion');
    assert(card()!.querySelector('.execute-button') !== null, 'completed card must keep its Run button');

    const execDeadline = Date.now() + 4000;
    while (Date.now() < execDeadline && calls.length < 1) await sleep(50);
    assert(
      calls.length === 1 && calls[0] === 'streaming-marker',
      `expected exactly one execution of the closed call, got ${JSON.stringify(calls)}`,
    );

    await waitFor(() => page.sentMessages.length > 0, 5000, 'the recovered call did not return its result');
    await sleep(2500);
    assert(card()!.querySelector('.stalled-indicator') === null, 'the warning must not reappear after completion');
    assert(!card()!.classList.contains('function-stalled'), 'stalled styling must not reappear after completion');
    assert(calls.length === 1, `completion must not trigger a second execution, got ${JSON.stringify(calls)}`);
    assert(page.sentMessages.length === 1, 'a recovered call must submit exactly one message');
    assert((page.sentMessages[0].match(/<function_result\b/g) || []).length === 1, 'expected one result block');
    assert(page.sentMessages[0].includes('ok:streaming-marker'), 'the submitted result must belong to this call');
  });

  // Test 5c: Negative control — a genuinely truncated stream keeps its warning and never executes.
  await runTest('Truly truncated single-call stream keeps its warning without executing', async () => {
    document.body.innerHTML = '';
    startStalledStreamDetection();

    const pre = document.createElement('pre');
    pre.textContent = [
      JSON.stringify({ type: 'function_call_start', name: 'webcodex.run_shell', call_id: 7 }),
      JSON.stringify({ type: 'parameter', key: 'project', value: '~p1' }),
      JSON.stringify({ type: 'parameter', key: 'command', value: 'never-closed' }),
    ].join('\n');
    document.body.appendChild(pre);
    assert(checkForUnprocessedFunctionCalls() === 1, 'truncated block must still render');

    const card = (): HTMLElement | null => document.querySelector<HTMLElement>('.function-block');
    const warnDeadline = Date.now() + 9000;
    while (Date.now() < warnDeadline && !card()?.querySelector('.abruptly-ended-indicator')) await sleep(50);
    assert(!!card()?.querySelector('.abruptly-ended-indicator'), 'truncated stream must keep warning the user');

    // A further chunk that still leaves the call open must not clear the warning either.
    pre.textContent += '\n';
    await sleep(1200);
    assert(
      !!card()?.querySelector('.abruptly-ended-indicator'),
      'warning must stay while the call is still unclosed',
    );
    assert(card()!.classList.contains('function-stalled'), 'stalled state must stay on the truncated card');
    assert(card()!.querySelector('.execute-button') === null, 'a truncated card must not offer Run');
    assert(
      (window as any).__mcpExecPending === 0 && (window as any).__mcpAutoExecScheduled === 0,
      'a truncated card must not schedule or run anything',
    );
  });

  // Test 5d: Mixed multi-call — the late -s1 segment clears only itself once it closes; the already
  // completed sibling is neither warned nor cleared as a side effect.
  await runTest('Multi-call late segment clears only its own warning after sibling already completed', async () => {
    document.body.innerHTML = '';
    startStalledStreamDetection();

    const pre = document.createElement('pre');
    pre.textContent = [
      JSON.stringify({ type: 'function_call_start', name: 'webcodex.run_shell', call_id: 1 }),
      JSON.stringify({ type: 'parameter', key: 'command', value: 'first-call' }),
      JSON.stringify({ type: 'function_call_end', call_id: 1 }),
      JSON.stringify({ type: 'function_call_start', name: 'webcodex.run_shell', call_id: 2 }),
      JSON.stringify({ type: 'parameter', key: 'command', value: 'second-call' }),
    ].join('\n');
    document.body.appendChild(pre);
    assert(checkForUnprocessedFunctionCalls() === 1, 'multi-call block must render');

    const baseId = pre.getAttribute('data-block-id')!;
    const card0 = document.querySelector<HTMLElement>(`.function-block[data-block-id="${baseId}"]`)!;
    const card1 = document.querySelector<HTMLElement>(`.function-block[data-block-id="${baseId}-s1"]`)!;
    assert(!!card0 && !!card1, 'both cards must exist');
    assert(!card0.classList.contains('function-loading'), 'first call must already be closed');
    assert(card0.querySelector('.execute-button') !== null, 'the closed first call must keep its Run button');
    assert(card1.classList.contains('function-loading'), 'second call must still be loading');

    const warnDeadline = Date.now() + 9000;
    while (Date.now() < warnDeadline && !card1.querySelector('.abruptly-ended-indicator')) await sleep(50);
    assert(!!card1.querySelector('.abruptly-ended-indicator'), 'the open segment must show its own warning');
    assert(
      card0.querySelector('.stalled-indicator') === null && !card0.classList.contains('function-stalled'),
      'the already completed sibling must not be warned',
    );

    pre.textContent = [
      JSON.stringify({ type: 'function_call_start', name: 'webcodex.run_shell', call_id: 1 }),
      JSON.stringify({ type: 'parameter', key: 'command', value: 'first-call' }),
      JSON.stringify({ type: 'function_call_end', call_id: 1 }),
      JSON.stringify({ type: 'function_call_start', name: 'webcodex.run_shell', call_id: 2 }),
      JSON.stringify({ type: 'parameter', key: 'command', value: 'second-call' }),
      JSON.stringify({ type: 'function_call_end', call_id: 2 }),
    ].join('\n');
    const closeDeadline = Date.now() + 5000;
    while (Date.now() < closeDeadline && !card1.classList.contains('function-complete')) await sleep(50);
    assert(card1.classList.contains('function-complete'), 'late segment must complete through the live update path');
    assert(
      card1.querySelector('.stalled-indicator') === null,
      'the recovered segment must drop its own warning',
    );
    assert(!card1.classList.contains('function-stalled'), 'the recovered segment must drop stalled styling');
    assert(!!card1.querySelector('.execute-button'), 'the recovered segment must also be runnable');
    assert(
      card0.querySelector('.stalled-indicator') === null && !card0.classList.contains('function-stalled'),
      'the sibling must stay clean after the late segment recovers',
    );

    // A queued repeat update of the same closed block must not re-attach the old warning.
    pre.textContent += '\n';
    await sleep(1200);
    assert(card0.querySelector('.stalled-indicator') === null, 'sibling warning must not be re-attached');
    assert(card1.querySelector('.stalled-indicator') === null, 'late segment warning must not be re-attached');
    assert(
      (window as any).__mcpExecPending === 0 && (window as any).__mcpAutoExecScheduled === 0,
      'automation is off: no execution may be scheduled by the warning cleanup',
    );
  });

  for (const secondAlreadyOpen of [true, false]) {
    const timing = secondAlreadyOpen ? 'open together' : 'opened after the first warning';
    await runTest(`Two paused calls recover independently: ${timing}`, async () => {
      document.body.innerHTML = '';
      startStalledStreamDetection();
      const start = (id: number) => JSON.stringify({ type: 'function_call_start', name: 'run_shell', call_id: id });
      const end = (id: number) => JSON.stringify({ type: 'function_call_end', call_id: id });
      const parameter = (id: number) => JSON.stringify({ type: 'parameter', key: 'command', value: `probe-${id}` });
      const first = [start(1), parameter(1)];
      const second = [start(2), parameter(2)];
      const pre = document.createElement('pre');
      pre.textContent = (secondAlreadyOpen ? first.concat(second) : first).join('\n');
      document.body.append(pre);
      assert(checkForUnprocessedFunctionCalls() === 1, 'streaming source must render');
      const base = pre.dataset.blockId!;
      const card = (id: string) => document.querySelector<HTMLElement>(`.function-block[data-block-id="${id}"]`);
      const warns = (id: string) => !!card(id)?.querySelector('.abruptly-ended-indicator');
      const runnable = (id: string) => !!card(id)?.querySelector('.execute-button');
      const sibling = `${base}-s1`;
      await waitFor(() => warns(base) && (!secondAlreadyOpen || warns(sibling)), 9000, 'open calls should warn');

      const mixed = [...first, end(1), ...second];
      pre.textContent = mixed.join('\n');
      await waitFor(() => !warns(base) && runnable(base), 5000, 'first closed call must recover');
      await waitFor(() => warns(sibling), 9000, 'second open call must warn even after the first one recovers');
      assert(!runnable(sibling), 'second call is still incomplete');
      pre.textContent = [...mixed, end(2)].join('\n');
      await waitFor(() => !warns(sibling) && runnable(sibling), 5000, 'second closed call must recover');
      assert(!warns(base) && runnable(base), 'first card must stay runnable without a warning');
    });
  }

  // Test 5e: The existing XML completion path clears the same warning.
  await runTest('XML function call clears the abrupt warning once function_calls closes', async () => {
    document.body.innerHTML = '';
    startStalledStreamDetection();

    const pre = document.createElement('pre');
    pre.textContent =
      '<function_calls>\n<invoke name="webcodex.run_shell" call_id="x1">\n<parameter name="command">echo hi';
    document.body.appendChild(pre);
    assert(checkForUnprocessedFunctionCalls() === 1, 'XML block must render');

    const card = (): HTMLElement | null => document.querySelector<HTMLElement>('.function-block');
    const warnDeadline = Date.now() + 9000;
    while (Date.now() < warnDeadline && !card()?.querySelector('.abruptly-ended-indicator')) await sleep(50);
    assert(!!card()?.querySelector('.abruptly-ended-indicator'), 'unclosed XML call must warn');

    pre.textContent =
      '<function_calls>\n<invoke name="webcodex.run_shell" call_id="x1">\n<parameter name="command">echo hi</parameter>\n</invoke>\n</function_calls>';
    const closeDeadline = Date.now() + 5000;
    while (Date.now() < closeDeadline && !card()?.classList.contains('function-complete')) await sleep(50);
    assert(card()!.classList.contains('function-complete'), 'closed XML call must complete');
    assert(card()!.querySelector('.stalled-indicator') === null, 'closed XML call must drop the warning');
    assert(!card()!.classList.contains('function-stalled'), 'closed XML call must drop stalled styling');
  });

  // Test 6: Remind inserts lightweight MCP Reminder chip and flushes cleanly with user draft on submit
  await runTest('Gemini Remind chip inserts lightweight reminder and flushes with draft', async () => {
    window.__setMockPath('/app/chat-remind-chip');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    const reminder = generateInstructionReminder([
      { name: 'webcodex.list_projects', schema: '{}', description: 'List projects.' },
      { name: 'webcodex.run_shell', schema: '{}', description: 'Run shell.' },
      { name: 'webcodex.edit_project_files', schema: '{}', description: 'Edit files.' },
    ], false);
    assert(reminder.length > 0 && reminder.length < 750, `Expected compact reminder, got ${reminder.length} chars`);

    const ok = await adapter.insertText(reminder, { source: 'instructions', label: 'MCP Reminder' });
    assert(ok === true, 'Expected insertText for MCP Reminder to succeed');

    const sent = await adapter.submitForm();
    assert(sent === true, 'Expected submitForm to flush and send MCP Reminder');
    assert(page.sentMessages.length === 1, 'Expected 1 sent message');
    assert(page.sentMessages[0].includes('[MCP SuperAssistant reminder]'), 'Sent message must include reminder header');
  });

  const makeJsonlPre = (blockId: string, name: string, callId: number, command: string, complete = true): HTMLPreElement => {
    const pre = document.createElement('pre');
    pre.setAttribute('data-block-id', blockId);
    const lines = [
      JSON.stringify({ type: 'function_call_start', name, call_id: callId }),
      JSON.stringify({ type: 'parameter', key: 'command', value: command }),
    ];
    if (complete) {
      lines.push(JSON.stringify({ type: 'function_call_end', call_id: callId }));
    }
    pre.textContent = lines.join('\n');
    return pre;
  };

  // Test 7: Gemini historical-conversation replay gate
  await runTest('Gemini turn gate blocks historical cards across reload/hydration/navigation and allows current turn & live streams', async () => {
    window.__setMockPath('/app/chat-history');
    document.body.innerHTML = '';

    let autoExecCalls: Array<{ name: string; command: string }> = [];
    (window as any).__mcpAutomationState = {
      autoExecute: true,
      autoInsert: false,
      autoSubmit: false,
      autoDiscovery: true,
      autoExecuteDelay: 0,
    };
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (name: string, args: any) => {
        autoExecCalls.push({ name, command: String(args?.command ?? '') });
        return 'ok';
      },
    };

    // Mount existing history BEFORE initializeGeminiTurnGate + render
    const oldTurn1 = document.createElement('model-response');
    const preOld1 = makeJsonlPre('hist-1', 'run_shell', 38, 'pnpm -F @extension/content-script type-check');
    oldTurn1.appendChild(preOld1);
    const userQuery1 = document.createElement('user-query');
    userQuery1.textContent = 'Earlier question';
    document.body.append(oldTurn1, userQuery1);

    initializeGeminiTurnGate();
    resetGeminiTurnGateForTests();

    assert(renderFunctionCall(preOld1, { current: false }), 'hist-1 should render');

    // Late-hydrated historical final response (including incremental partial->complete hydration WITHOUT Stop button)
    const lateHistTurn = document.createElement('model-response');
    const preLateHist = makeJsonlPre('hist-2', 'run_shell', 39, 'echo late-history', false);
    lateHistTurn.appendChild(preLateHist);
    document.body.appendChild(lateHistTurn);
    assert(renderFunctionCall(preLateHist, { current: false }), 'hist-2 partial should render');
    preLateHist.textContent = makeJsonlPre('hist-2', 'run_shell', 39, 'echo late-history', true).textContent;
    assert(renderFunctionCall(preLateHist, { current: false }), 'hist-2 complete should render');

    await sleep(750);
    assert(autoExecCalls.length === 0, `Historical Gemini cards must not auto-execute, got ${autoExecCalls.length}`);

    // Manual Run click still works on historical card, without dispatching auto-delivery events into chat
    let completionEvents = 0;
    const onComplete = () => {
      completionEvents++;
    };
    document.addEventListener('mcp:tool-execution-complete', onComplete);
    const manualBtn = document.querySelector<HTMLButtonElement>('.function-block[data-block-id="hist-1"] .execute-button');
    assert(manualBtn !== null, 'hist-1 must have manual Run button');
    manualBtn!.click();
    await sleep(50);
    document.removeEventListener('mcp:tool-execution-complete', onComplete);
    assert(autoExecCalls.length === 1 && autoExecCalls[0].command.includes('type-check'), 'Manual click on historical card must execute');
    assert(completionEvents === 0, `Manual Run on historical Gemini card must not auto-deliver, got ${completionEvents} event(s)`);

    // Navigate to /app (new chat), submit prompt (via trusted Enter), migrate /app -> /app/new-123
    autoExecCalls = [];
    window.__setMockPath('/app');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    page.editor.textContent = 'Run new task';
    const enterEv = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    page.editor.dispatchEvent(enterEv);

    window.__setMockPath('/app/new-123');
    const oldInsertedBeforeLatest = document.createElement('model-response');
    const prePrior = makeJsonlPre('prior-in-chat', 'run_shell', 40, 'echo prior-turn');
    oldInsertedBeforeLatest.appendChild(prePrior);
    const latestUserQuery = document.createElement('user-query');
    latestUserQuery.textContent = 'Run new task';
    const currentResponse = document.createElement('model-response');
    const preCurrent = makeJsonlPre('cur-1', 'run_shell', 41, 'echo current-turn');
    currentResponse.appendChild(preCurrent);
    document.body.append(oldInsertedBeforeLatest, latestUserQuery, currentResponse);

    renderFunctionCall(prePrior, { current: false });
    renderFunctionCall(preCurrent, { current: false });
    await sleep(750);
    assert(
      autoExecCalls.length === 1 && autoExecCalls[0].command === 'echo current-turn',
      `Only current-turn card should auto-execute, got ${JSON.stringify(autoExecCalls)}`,
    );

    // Navigating to a different conversation disarms the gate and blocks its cards
    autoExecCalls = [];
    window.__setMockPath('/app/other-456');
    const otherChatResponse = document.createElement('model-response');
    const preOther = makeJsonlPre('other-1', 'run_shell', 42, 'echo other-chat');
    otherChatResponse.appendChild(preOther);
    document.body.appendChild(otherChatResponse);
    renderFunctionCall(preOther, { current: false });
    await sleep(750);
    assert(autoExecCalls.length === 0, 'Cards in another conversation after navigation must not auto-execute');

    // Live-streaming regeneration (incomplete -> complete with visible Stop button) without composer send still auto-executes
    autoExecCalls = [];
    const regenStop = document.createElement('button');
    regenStop.className = 'stop-button';
    regenStop.setAttribute('aria-label', 'Stop generating');
    Object.assign(regenStop.style, { width: '36px', height: '36px', display: 'inline-block' });
    document.body.appendChild(regenStop);
    const regenResponse = document.createElement('model-response');
    const preRegen = makeJsonlPre('regen-1', 'run_shell', 43, 'echo live-regen', false);
    regenResponse.appendChild(preRegen);
    document.body.appendChild(regenResponse);
    renderFunctionCall(preRegen, { current: false });
    preRegen.textContent = makeJsonlPre('regen-1', 'run_shell', 43, 'echo live-regen', true).textContent;
    regenStop.remove();
    renderFunctionCall(preRegen, { current: false });
    await sleep(750);
    assert(
      autoExecCalls.length === 1 && autoExecCalls[0].command === 'echo live-regen',
      `Live streaming regeneration should auto-execute, got ${JSON.stringify(autoExecCalls)}`,
    );
    void adapter;
  });

  // Test 8: Failed mcpClient.callTool invocation is recorded in storeExecutedFunction while pre-flight !isReady() and context-invalid errors are not
  await runTest('Failed callTool execution is persisted in execution history while pre-flight !isReady and context-invalid are not', async () => {
    window.__setMockPath('/app/chat-fail-history');
    document.body.innerHTML = '';
    (window as any).__mcpAutomationState = {
      autoExecute: false,
      autoInsert: false,
      autoSubmit: false,
      autoDiscovery: false,
    };

    const preFail = makeJsonlPre('fail-1', 'run_shell', 50, 'echo fail-me');
    const preNotReady = makeJsonlPre('notready-1', 'run_shell', 51, 'echo not-ready');
    const preCtxInvalid = makeJsonlPre('ctxinvalid-1', 'run_shell', 52, 'echo ctx-invalid');
    document.body.append(preFail, preNotReady, preCtxInvalid);

    renderFunctionCall(preFail, { current: false });
    renderFunctionCall(preNotReady, { current: false });
    renderFunctionCall(preCtxInvalid, { current: false });

    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async () => {
        throw new Error('Command exited with status 1');
      },
    };
    const failBtn = document.querySelector<HTMLButtonElement>('.function-block[data-block-id="fail-1"] .execute-button');
    assert(failBtn !== null, 'fail-1 Run button must exist');
    failBtn!.click();
    await sleep(50);

    const failCard = document.querySelector('.function-block[data-block-id="fail-1"]');
    assert(failCard?.classList.contains('exec-error'), 'fail-1 should be marked exec-error');

    const recordedFail = getPreviousExecution('run_shell', '50', '');
    // Verify via storage key scan using actual computed signature
    const rawHistory = JSON.parse(localStorage.getItem('mcp_url_based_function_history') || '{}');
    const bucket = rawHistory[window.location.href] || {};
    const failEntries = Object.values(bucket).filter((e: any) => e.functionName === 'run_shell' && e.callId === '50');
    assert(failEntries.length === 1, `Expected failed call_id=50 to be stored in execution history, got ${failEntries.length}`);
    void recordedFail;

    let ctxEvents = 0;
    const onCtxComplete = () => {
      ctxEvents++;
    };
    document.addEventListener('mcp:tool-execution-complete', onCtxComplete);
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async () => {
        throw new Error('Extension context is invalid - cannot send message');
      },
    };
    const ctxBtn = document.querySelector<HTMLButtonElement>('.function-block[data-block-id="ctxinvalid-1"] .execute-button');
    assert(ctxBtn !== null, 'ctxinvalid-1 Run button must exist');
    ctxBtn!.click();
    await sleep(50);
    document.removeEventListener('mcp:tool-execution-complete', onCtxComplete);
    assert(ctxEvents === 0, `Context-invalid error must not dispatch completion event, got ${ctxEvents}`);

    (window as any).mcpClient = {
      isReady: () => false,
      callTool: async () => 'should not run',
    };
    const notReadyBtn = document.querySelector<HTMLButtonElement>('.function-block[data-block-id="notready-1"] .execute-button');
    assert(notReadyBtn !== null, 'notready-1 Run button must exist');
    notReadyBtn!.click();
    await sleep(50);

    const rawAfter = JSON.parse(localStorage.getItem('mcp_url_based_function_history') || '{}');
    const bucketAfter = rawAfter[window.location.href] || {};
    const notReadyEntries = Object.values(bucketAfter).filter(
      (e: any) => e.functionName === 'run_shell' && (e.callId === '51' || e.callId === '52'),
    );
    assert(notReadyEntries.length === 0, 'Pre-flight !isReady and context-invalid exits must not be stored in execution history');
  });

  await runTest('Gemini mounts chip bar above grid .text-input-field so 3+ chips never shift or crush editor', async () => {
    document.body.innerHTML = '';
    const container = document.createElement('div');
    container.className = 'input-area-container';
    Object.assign(container.style, { display: 'block', width: '760px' });

    const inputArea = document.createElement('div');
    inputArea.className = 'input-area';
    Object.assign(inputArea.style, { display: 'flex', flexDirection: 'column', width: '100%' });

    const textInputField = document.createElement('div');
    textInputField.className = 'text-input-field';
    Object.assign(textInputField.style, {
      display: 'grid',
      gridTemplateColumns: 'auto 1fr auto',
      width: '100%',
      alignItems: 'center',
    });

    const leading = document.createElement('div');
    leading.className = 'leading-actions-wrapper';
    Object.assign(leading.style, { width: '48px', height: '40px' });

    const textareaWrapper = document.createElement('div');
    textareaWrapper.className = 'text-input-field_textarea-wrapper';
    Object.assign(textareaWrapper.style, { minWidth: '0', width: '100%' });

    const editor = document.createElement('div');
    editor.className = 'ql-editor textarea new-input-ui';
    editor.setAttribute('contenteditable', 'true');
    Object.assign(editor.style, { display: 'block', width: '100%', minHeight: '40px' });
    textareaWrapper.appendChild(editor);

    const trailing = document.createElement('div');
    trailing.className = 'trailing-actions-wrapper';
    Object.assign(trailing.style, { width: '200px', height: '40px' });
    const micBtn = document.createElement('button');
    micBtn.type = 'button';
    micBtn.setAttribute('aria-label', 'Microphone');
    trailing.appendChild(micBtn);

    textInputField.append(leading, textareaWrapper, trailing);
    inputArea.appendChild(textInputField);
    container.appendChild(inputArea);
    document.body.appendChild(container);

    const adapter = setupGeminiAdapter();
    const baseline = editor.getBoundingClientRect();
    assert(baseline.width > 0 && baseline.height > 0, `Expected non-zero baseline editor box, got ${baseline.width}x${baseline.height}`);

    for (let i = 1; i <= 3; i++) {
      const ok = await adapter.insertText(`<function_result call_id="${i}">tool output payload ${i} ${'x'.repeat(240)}</function_result>`, {
        source: 'tool-result',
      });
      assert(ok, `insertText #${i} must succeed`);

      const chipHost = document.getElementById('mcp-input-chips-host');
      assert(chipHost !== null, `Chip host must exist after insert #${i}`);
      assert(
        chipHost!.parentElement === inputArea,
        `Chip host must mount in .input-area (not .text-input-field), got ${chipHost!.parentElement?.className}`,
      );

      const rect = editor.getBoundingClientRect();
      assert(
        Math.abs(rect.left - baseline.left) <= 1,
        `Editor left shifted after insert #${i}: baseline=${baseline.left}, got=${rect.left}`,
      );
      assert(
        rect.width > 0 && Math.abs(rect.width - baseline.width) <= 1,
        `Editor width changed after insert #${i}: baseline=${baseline.width}, got=${rect.width}`,
      );
      assert(rect.height > 0, `Editor height collapsed after insert #${i}: ${rect.height}`);
    }

    const chipHost = document.getElementById('mcp-input-chips-host');
    const renderedChips = chipHost?.shadowRoot?.querySelectorAll('.chip') ?? [];
    assert(renderedChips.length === 3, `Expected 3 rendered chips, got ${renderedChips.length}`);
    inputChips.teardown();
  });

  // Test 10: Multi-call JSONL completes Card 2 (-s1) even when Card 1 already has .function-complete
  await runTest('Multi-call JSONL renders final chunk of 2nd card even after 1st card already completed', async () => {
    document.body.innerHTML = '';

    const pre = document.createElement('pre');
    // Step 1: Call 1 partial -> initial render leaves Card 0 loading
    pre.textContent = [
      '{"type":"function_call_start","name":"webcodex.run_shell","call_id":1}',
      '{"type":"parameter","key":"project","value":"~p1"}',
    ].join('\n');
    document.body.appendChild(pre);

    assert(checkForUnprocessedFunctionCalls() === 1, 'Expected initial block to render');
    const assignedId = pre.getAttribute('data-block-id')!;
    const card0 = document.querySelector<HTMLElement>(`.function-block[data-block-id="${assignedId}"]`)!;
    assert(card0.classList.contains('function-loading'), 'Card 0 should start loading');

    // Step 2: Call 1 ends -> transitions Card 0 to .function-complete
    pre.textContent = [
      '{"type":"function_call_start","name":"webcodex.run_shell","call_id":1}',
      '{"type":"parameter","key":"project","value":"~p1"}',
      '{"type":"parameter","key":"command","value":"echo ok"}',
      '{"type":"function_call_end","call_id":1}',
    ].join('\n');
    assert(renderFunctionCall(pre, { current: false }) === true, 'Call 1 completion render should run');
    assert(card0.classList.contains('function-complete'), 'Card 0 should now have .function-complete');

    // Step 3: Call 2 starts (incomplete) -> creates Card 1 (-s1) in .function-loading
    pre.textContent = [
      '{"type":"function_call_start","name":"webcodex.run_shell","call_id":1}',
      '{"type":"parameter","key":"project","value":"~p1"}',
      '{"type":"parameter","key":"command","value":"echo ok"}',
      '{"type":"function_call_end","call_id":1}',
      '{"type":"function_call_start","name":"webcodex.read_files","call_id":2}',
      '{"type":"parameter","key":"project","value":"~p1"}',
    ].join('\n');
    assert(renderFunctionCall(pre, { current: false }) === true, 'Call 2 partial render should run');
    const card1 = document.querySelector<HTMLElement>(`.function-block[data-block-id="${assignedId}-s1"]`)!;
    assert(card1 !== null, 'Card 1 (-s1) must exist');
    assert(card1.classList.contains('function-loading'), 'Card 1 should start in function-loading');

    // Step 4: Call 2 final chunk (`items` + `function_call_end`) flips functionInfo.isComplete = true
    // while Card 0 ALREADY has .function-complete. Card 1 must NOT be skipped!
    pre.textContent = [
      '{"type":"function_call_start","name":"webcodex.run_shell","call_id":1}',
      '{"type":"parameter","key":"project","value":"~p1"}',
      '{"type":"parameter","key":"command","value":"echo ok"}',
      '{"type":"function_call_end","call_id":1}',
      '{"type":"function_call_start","name":"webcodex.read_files","call_id":2}',
      '{"type":"parameter","key":"project","value":"~p1"}',
      '{"type":"parameter","key":"items","value":[{"path":"detailed-design.md","start_line":1,"limit":50}]}',
      '{"type":"function_call_end","call_id":2}',
    ].join('\n');
    assert(renderFunctionCall(pre, { current: false }) === true, 'Call 2 completion render must NOT be skipped');
    assert(!card1.classList.contains('function-loading'), 'Card 1 must lose function-loading');
    assert(card1.classList.contains('function-complete'), 'Card 1 must gain function-complete');
    assert(card1.querySelector('.spinner') === null, 'Card 1 .spinner must be removed');
    assert(card1.querySelector('.execute-button') !== null, 'Card 1 must render Run button');
    assert(card1.textContent?.includes('detailed-design.md'), 'Card 1 must include final items parameter');
  });

  // Test 11: Structured MCP 400 / JSON-RPC errors mentioning `timeout_secs` stay verbatim while real timeouts stay friendly
  await runTest('Structured MCP 400 error containing timeout_secs is preserved verbatim while plain timeout shows friendly message', async () => {
    document.body.innerHTML = '';
    localStorage.clear();
    (window as any).__mcpAutomationSettings = {
      autoExecute: false,
      autoInsert: false,
      autoSubmit: false,
      autoDiscovery: true,
      autoExecuteDelay: 0,
    };

    const preA = document.createElement('pre');
    preA.setAttribute('data-block-id', 'err400-a');
    preA.textContent = [
      '{"type":"function_call_start","name":"webcodex.search_project_texts","call_id":101}',
      '{"type":"parameter","key":"project","value":"~p1"}',
      '{"type":"parameter","key":"queries","value":["bad"]}',
      '{"type":"function_call_end","call_id":101}',
    ].join('\n');
    document.body.appendChild(preA);
    assert(renderFunctionCall(preA, { current: false }) === true, 'preA should render');

    const schemaErr =
      'MCP error 400: Streamable HTTP error: Error POSTing to endpoint: {"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"invalid arguments for tool \'search_project_texts\': queries[0]: invalid value or type"}} Expected input_schema: {"timeout_secs":{"type":"integer"}}';
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async () => {
        throw new Error(schemaErr);
      },
    };

    const runBtnA = document.querySelector<HTMLButtonElement>('.function-block[data-block-id="err400-a"] .execute-button');
    assert(runBtnA !== null, 'Card A must render Run button');
    runBtnA!.click();
    await sleep(60);

    const errTextA = document.querySelector('.function-block[data-block-id="err400-a"] .function-result-error')?.textContent || '';
    assert(errTextA.includes('MCP error 400'), `Expected MCP error 400 preserved, got: ${errTextA}`);
    assert(errTextA.includes('invalid arguments'), `Expected invalid arguments preserved, got: ${errTextA}`);
    assert(errTextA.includes('timeout_secs'), `Expected timeout_secs preserved, got: ${errTextA}`);
    assert(!errTextA.includes('Request timed out. Please try again.'), `Structured 400 must not be rewritten as timeout: ${errTextA}`);

    const preB = document.createElement('pre');
    preB.setAttribute('data-block-id', 'err400-b');
    preB.textContent = [
      '{"type":"function_call_start","name":"webcodex.run_shell","call_id":102}',
      '{"type":"parameter","key":"project","value":"~p1"}',
      '{"type":"parameter","key":"command","value":"echo ok"}',
      '{"type":"function_call_end","call_id":102}',
    ].join('\n');
    document.body.appendChild(preB);
    assert(renderFunctionCall(preB, { current: false }) === true, 'preB should render');

    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async () => {
        throw new Error('Request timeout after 30000ms');
      },
    };

    const runBtnB = document.querySelector<HTMLButtonElement>('.function-block[data-block-id="err400-b"] .execute-button');
    assert(runBtnB !== null, 'Card B must render Run button');
    runBtnB!.click();
    await sleep(60);

    const errTextB = document.querySelector('.function-block[data-block-id="err400-b"] .function-result-error')?.textContent || '';
    assert(errTextB.includes('Request timed out. Please try again.'), `Plain timeout must still map to friendly message, got: ${errTextB}`);

    const preC = document.createElement('pre');
    preC.setAttribute('data-block-id', 'err-unknown-c');
    preC.textContent = [
      '{"type":"function_call_start","name":"webcodex.edit_file","call_id":103}',
      '{"type":"parameter","key":"path","value":"a.kt"}',
      '{"type":"function_call_end","call_id":103}',
    ].join('\n');
    document.body.appendChild(preC);
    assert(renderFunctionCall(preC, { current: false }) === true, 'preC should render');

    const unknownErr =
      'Unknown tool "webcodex.edit_file" is not available in the current tool list. Do NOT stop or ask the user to refresh tools/list; the tool list is already live. Available tools: webcodex.run_shell, webcodex.check_timeout, webcodex.test_connection. Retry immediately with a valid tool name.';
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async () => {
        throw new Error(unknownErr);
      },
    };

    const runBtnC = document.querySelector<HTMLButtonElement>('.function-block[data-block-id="err-unknown-c"] .execute-button');
    assert(runBtnC !== null, 'Card C must render Run button');
    runBtnC!.click();
    await sleep(60);

    const errTextC = document.querySelector('.function-block[data-block-id="err-unknown-c"] .function-result-error')?.textContent || '';
    assert(errTextC.includes('Unknown tool "webcodex.edit_file"'), `Unknown tool message must be preserved, got: ${errTextC}`);
    assert(!errTextC.includes('Connection lost'), `Unknown tool must not be rewritten as connection lost: ${errTextC}`);
    assert(!errTextC.includes('Request timed out'), `Unknown tool must not be rewritten as timeout: ${errTextC}`);
  });

  // Test 12: Remind + user prompt folds as expandable MCP Reminder (not empty Tool result), both with `---` and `<hr>`
  await runTest('Remind merged with user prompt folds as expandable MCP Reminder rather than empty Tool result', async () => {
    document.body.innerHTML = '';

    const reminderBody =
      '[MCP SuperAssistant reminder]\nEmit raw ```jsonl call(s), then STOP for <function_result> (never fabricate):\nCore: webcodex.list_projects.';

    // Case A: Literal `\n\n---\n` separator preserved
    const elA = document.createElement('div');
    elA.className = 'query-content';
    elA.textContent = `Check why auth failed\n\n---\n${reminderBody}`;
    document.body.appendChild(elA);

    assert(renderFunctionResult(elA, { current: false }) === true, 'Remind + prompt (---) must render as system/reminder box');
    assert(elA.querySelector('.function-result-container') === null, 'Remind must NOT render as Tool result');
    const userTextA = elA.querySelector('.system-message-user-text')?.textContent?.trim();
    assert(userTextA === 'Check why auth failed', `Expected user prompt preserved above pill, got: ${userTextA}`);
    const titleA = elA.querySelector('.system-message-container .function-name-text')?.textContent?.trim() || '';
    assert(
      titleA === 'MCP Reminder' || titleA === 'MCP提醒',
      `Expected MCP Reminder header, got: ${titleA}`,
    );
    const btnA = elA.querySelector<HTMLButtonElement>('.system-message-container .expand-button');
    assert(btnA !== null, 'Expected expand button on Remind pill');
    btnA!.click();
    assert(elA.querySelector('.system-message-container')?.classList.contains('expanded'), 'Clicking expand must expand Remind content');
    const contentA = elA.querySelector('.system-message-content')?.textContent || '';
    assert(contentA.includes('[MCP SuperAssistant reminder]') && contentA.includes('Emit raw'), `Expanded Remind must show full body, got: ${contentA}`);

    // Case B: Markdown host converted `\n\n---\n` into `<hr>`, so `---` is absent from textContent
    const elB = document.createElement('div');
    elB.className = 'query-content';
    elB.innerHTML = `<p>Summarize this repo</p><hr><p>${reminderBody}</p>`;
    document.body.appendChild(elB);

    assert(renderFunctionResult(elB, { current: false }) === true, 'Remind + prompt (<hr>) must render as system/reminder box');
    assert(elB.querySelector('.function-result-container') === null, 'Remind (<hr>) must NOT render as Tool result');
    const userTextB = elB.querySelector('.system-message-user-text')?.textContent?.trim();
    assert(userTextB === 'Summarize this repo', `Expected user prompt preserved for <hr>, got: ${userTextB}`);
    elB.querySelector<HTMLButtonElement>('.system-message-container .expand-button')!.click();
    assert(elB.querySelector('.system-message-container')?.classList.contains('expanded'), 'Clicking expand (<hr>) must expand Remind content');
    assert(
      elB.querySelector('.system-message-content')?.textContent?.includes('[MCP SuperAssistant reminder]'),
      'Expanded Remind (<hr>) must contain reminder body',
    );

    // Case C: Plain prompt merely mentioning `<function_result>` without closing tag stays untouched
    const elC = document.createElement('div');
    elC.className = 'query-content';
    elC.textContent = 'Explain what <function_result> tag means';
    document.body.appendChild(elC);
    assert(renderFunctionResult(elC, { current: false }) === false, 'Unpaired <function_result> prose must NOT be collapsed');
  });

  // Test 13: mutationObserver + renderFunctionCall + monitorNode share exact blockId on fresh <pre>
  await runTest('mutationObserver and monitorNode use the exact data-block-id assigned by renderFunctionCall', async () => {
    document.body.innerHTML = '';

    const pre = document.createElement('pre');
    pre.textContent = [
      '{"type":"function_call_start","name":"run_shell","call_id":1}',
      '{"type":"parameter","key":"command","value":"echo one"}',
    ].join('\n');
    document.body.appendChild(pre);

    assert(pre.getAttribute('data-block-id') === null, 'Fresh <pre> must start without data-block-id');
    assert(checkForUnprocessedFunctionCalls() === 1, 'Expected 1 newly processed function block');

    const assignedId = pre.getAttribute('data-block-id');
    const monitoredId = pre.getAttribute('data-monitored-node');
    assert(!!assignedId, 'renderFunctionCall must assign data-block-id on source <pre>');
    assert(
      monitoredId === assignedId,
      `monitorNode must register exact assigned blockId (expected ${assignedId}, got ${monitoredId})`,
    );
    assert(streamingObservers.has(assignedId!), `streamingObservers must contain ${assignedId}`);
    assert(streamingLastUpdated.has(assignedId!), `streamingLastUpdated must contain ${assignedId}`);
  });

  // Test 14: 3-call batch waits through auto-exec delay of Call 2 and live streaming of Call 3, then submits once
  await runTest('Multi-call batch (3 calls) waits for scheduled auto-exec delay and streaming sibling card before submitting once', async () => {
    window.__setMockPath('/app/chat-multi-call-batch');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    await automationService.initialize();
    notifyGeminiSubmission();

    useUIStore.setState(state => ({
      ...state,
      preferences: {
        ...state.preferences,
        autoExecute: true,
        autoInsert: true,
        autoSubmit: true,
        autoExecuteDelay: 0.9,
        autoInsertDelay: 0,
        autoSubmitDelay: 0,
      },
    }));
    await automationService.updateAutomationStateOnWindow();

    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (_name: string, args: any) => {
        await sleep(30);
        return `out:${args?.command ?? ''}`;
      },
    };

    const response = document.createElement('model-response');
    const pre = document.createElement('pre');
    // Call 1 complete, Call 2 still streaming (no data-block-id beforehand!)
    pre.textContent = [
      '{"type":"function_call_start","name":"run_shell","call_id":1}',
      '{"type":"parameter","key":"command","value":"step-1"}',
      '{"type":"function_call_end","call_id":1}',
      '{"type":"function_call_start","name":"run_shell","call_id":2}',
      '{"type":"parameter","key":"command","value":"step-2"}',
    ].join('\n');
    response.appendChild(pre);
    document.body.appendChild(response);

    assert(checkForUnprocessedFunctionCalls() === 1, 'Initial multi-call <pre> should process');
    const baseId = pre.getAttribute('data-block-id')!;
    assert(pre.getAttribute('data-monitored-node') === baseId, 'Monitored id must match rendered baseId');

    // Wait for Call 1 to auto-execute (~1400ms with autoExecuteDelay=0.9s + 500ms) and insert Result 1.
    // Call 2 is still streaming (.function-loading).
    const waitForResult1 = Date.now() + 3000;
    while (Date.now() < waitForResult1) {
      if (document.querySelector(`.function-block[data-block-id="${baseId}"] .function-result-success`)) break;
      await sleep(50);
    }
    assert(
      !!document.querySelector(`.function-block[data-block-id="${baseId}"] .function-result-success`),
      'Call 1 should have completed execution',
    );

    // Complete Call 2 (enters 1400ms auto-exec delay -> __mcpAutoExecScheduled > 0) and start streaming Call 3 (-s2).
    pre.textContent = [
      '{"type":"function_call_start","name":"run_shell","call_id":1}',
      '{"type":"parameter","key":"command","value":"step-1"}',
      '{"type":"function_call_end","call_id":1}',
      '{"type":"function_call_start","name":"run_shell","call_id":2}',
      '{"type":"parameter","key":"command","value":"step-2"}',
      '{"type":"function_call_end","call_id":2}',
      '{"type":"function_call_start","name":"run_shell","call_id":3}',
      '{"type":"parameter","key":"command","value":"step-3"}',
    ].join('\n');
    renderFunctionCall(pre, { current: false });
    assert(((window as any).__mcpAutoExecScheduled || 0) > 0, 'Call 2 must mark __mcpAutoExecScheduled while in auto-exec delay');

    // Wait 1200ms (past Call 1 baseDelay=1000ms) while Call 2 is still in its 1400ms auto-exec delay and Call 3 is streaming.
    await sleep(1200);
    assert(
      page.sentMessages.length === 0,
      `Must not submit while Call 2 is in auto-exec delay / Call 3 streaming, got ${page.sentMessages.length} sends`,
    );

    // Finish streaming Call 3; reduce delay so Call 3 executes promptly
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoExecuteDelay: 0 },
    }));
    await automationService.updateAutomationStateOnWindow();
    pre.textContent = [
      '{"type":"function_call_start","name":"run_shell","call_id":1}',
      '{"type":"parameter","key":"command","value":"step-1"}',
      '{"type":"function_call_end","call_id":1}',
      '{"type":"function_call_start","name":"run_shell","call_id":2}',
      '{"type":"parameter","key":"command","value":"step-2"}',
      '{"type":"function_call_end","call_id":2}',
      '{"type":"function_call_start","name":"run_shell","call_id":3}',
      '{"type":"parameter","key":"command","value":"step-3"}',
      '{"type":"function_call_end","call_id":3}',
    ].join('\n');
    renderFunctionCall(pre, { current: false });

    const submitDeadline = Date.now() + 6000;
    while (Date.now() < submitDeadline && page.sentMessages.length === 0) {
      await sleep(100);
    }
    assert(page.sentMessages.length === 1, `Expected 1 combined auto-submit, got ${page.sentMessages.length}`);
    assert(page.sentMessages[0].includes('out:step-1'), `Combined submit missing step-1: ${page.sentMessages[0]}`);
    assert(page.sentMessages[0].includes('out:step-2'), `Combined submit missing step-2: ${page.sentMessages[0]}`);
    assert(page.sentMessages[0].includes('out:step-3'), `Combined submit missing step-3: ${page.sentMessages[0]}`);

    // Confirm no stray follow-up submit happens
    await sleep(1200);
    assert(page.sentMessages.length === 1, `Expected no second stray submit, got ${page.sentMessages.length}`);
    void adapter;
  });

  // Test 15: Coalesced submit defers while Gemini Stop button is visible, then submits all results together after Stop clears
  await runTest('Coalesced auto-submit defers while Gemini Stop control is visible until generation finishes', async () => {
    window.__setMockPath('/app/chat-stop-defer');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    await automationService.initialize();

    page.setStop(true);
    assert(adapter.isGenerating() === true, 'GeminiAdapter.isGenerating() must be true while Stop control is visible');

    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '1', functionName: 'run_shell', result: '<function_result call_id="1">res-1</function_result>' },
      }),
    );
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '2', functionName: 'run_shell', result: '<function_result call_id="2">res-2</function_result>' },
      }),
    );

    // Wait well past baseDelay (1000ms) + settleDelayMs (800ms) while Stop is still visible
    await sleep(2200);
    assert(page.sentMessages.length === 0, `Must defer submit while Stop is visible, got ${page.sentMessages.length}`);
    assert(!(page.editor.textContent || '').includes('res-1'), 'Chips must not flush into editor while Stop is visible');

    // Call 3 finishes just before Stop clears
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '3', functionName: 'run_shell', result: '<function_result call_id="3">res-3</function_result>' },
      }),
    );
    await sleep(100);
    page.setStop(false);
    assert(adapter.isGenerating() === false, 'GeminiAdapter.isGenerating() must be false after Stop clears');

    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && page.sentMessages.length === 0) {
      await sleep(80);
    }
    assert(page.sentMessages.length === 1, `Expected 1 submit after Stop cleared, got ${page.sentMessages.length}`);
    assert(page.sentMessages[0].includes('res-1'), 'Missing res-1');
    assert(page.sentMessages[0].includes('res-2'), 'Missing res-2');
    assert(page.sentMessages[0].includes('res-3'), 'Missing res-3');
  });

  // Test 16: Late result arriving during handleAutoSubmit settleDelayMs preempts in-flight submit; transient Stop mid-settle reschedules without stranding
  await runTest('Late result during handleAutoSubmit settleDelayMs preempts stale submit and Stop mid-settle reschedules cleanly', async () => {
    // Subcase A: late result preempts in-flight handleAutoSubmit during its 800ms settle delay
    {
      window.__setMockPath('/app/chat-preempt-settle');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      await automationService.initialize();

      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '1', functionName: 'run_shell', result: '<function_result call_id="1">first</function_result>' },
        }),
      );

      // At 1300ms: baseDelay (1000ms) elapsed, handleAutoSubmit is mid-settle (800ms -> would submit at ~1800ms)
      await sleep(1300);
      assert(page.sentMessages.length === 0, 'Should still be in settleDelayMs at 1300ms');

      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '2', functionName: 'run_shell', result: '<function_result call_id="2">second</function_result>' },
        }),
      );

      // At +700ms (total 2000ms): original gen=1 submit would have fired at ~1800ms, must be preempted!
      await sleep(700);
      assert(page.sentMessages.length === 0, `Stale in-flight submit must be preempted, got ${page.sentMessages.length} sends`);

      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && page.sentMessages.length === 0) {
        await sleep(80);
      }
      assert(page.sentMessages.length === 1, `Expected 1 combined submit after preemption, got ${page.sentMessages.length}`);
      assert(page.sentMessages[0].includes('first') && page.sentMessages[0].includes('second'), `Combined submit must include both results: ${page.sentMessages[0]}`);
      void adapter;
    }

    // Subcase B: Stop button reappears mid-settle without any second tool call -> defers, then still submits once Stop clears
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app/chat-stop-mid-settle');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      await automationService.initialize();

      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '10', functionName: 'run_shell', result: '<function_result call_id="10">solo</function_result>' },
        }),
      );

      await sleep(1300);
      page.setStop(true);
      await sleep(900);
      assert(page.sentMessages.length === 0, 'Must defer when Stop reappears during settleDelayMs');

      page.setStop(false);
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && page.sentMessages.length === 0) {
        await sleep(80);
      }
      assert(page.sentMessages.length === 1, `Solo result must not be stranded after Stop clears, got ${page.sentMessages.length}`);
      assert(page.sentMessages[0].includes('solo'), `Expected solo result in submit: ${page.sentMessages[0]}`);
      void adapter;
    }
  });

  // Test 17 (P1): User editing draft or navigating while waiting for Stop to clear must NOT auto-send
  await runTest('User draft edit or navigation while waiting for Stop cancels auto-submit instead of sending edited draft', async () => {
    // Subcase A: User types draft while Stop is visible, then Stop clears (and even a sibling Call 2 arrives)
    {
      window.__setMockPath('/app/chat-stop-user-edit');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      await automationService.initialize();

      page.setStop(true);
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '1', functionName: 'run_shell', result: '<function_result call_id="1">res-edit-1</function_result>' },
        }),
      );
      await sleep(150);

      // User edits draft while waiting for Stop to clear
      page.editor.textContent = 'Hold on, let me add extra context';
      page.editor.dispatchEvent(new Event('input', { bubbles: true }));

      await sleep(250);
      page.setStop(false);

      // Wait past baseDelay + settleDelayMs
      await sleep(2200);
      assert(page.sentMessages.length === 0, `Edited user draft must never be auto-sent, got ${page.sentMessages.length} sends`);
      assert(
        page.editor.textContent === 'Hold on, let me add extra context',
        `Chips must not be flushed over user-edited draft, got: ${page.editor.textContent}`,
      );

      // A sibling Call 2 arriving while the user-edited draft is still in the editor must also not send it
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '2', functionName: 'run_shell', result: '<function_result call_id="2">res-edit-2</function_result>' },
        }),
      );
      await sleep(2200);
      assert(page.sentMessages.length === 0, `Sibling call must not auto-send existing user-edited draft, got ${page.sentMessages.length} sends`);

      // Once the user manually sends (clearing the editor), subsequent turns auto-submit normally
      page.btn.click();
      assert(page.sentMessages.length === 1, 'Manual send should succeed');
      await sleep(100);
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '3', functionName: 'run_shell', result: '<function_result call_id="3">next-turn-ok</function_result>' },
        }),
      );
      const deadline = Date.now() + 3500;
      while (Date.now() < deadline && page.sentMessages.length < 2) {
        await sleep(80);
      }
      assert(page.sentMessages.length === 2, `Next turn after manual send should auto-submit normally, got ${page.sentMessages.length}`);
      assert(page.sentMessages[1].includes('next-turn-ok'), `Expected next-turn-ok in second send: ${page.sentMessages[1]}`);
      void adapter;
    }

    // Subcase B: User navigates to another chat while waiting for Stop to clear
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app/chat-stop-nav-a');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      await automationService.initialize();

      page.setStop(true);
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '4', functionName: 'run_shell', result: '<function_result call_id="4">nav-res</function_result>' },
        }),
      );
      await sleep(150);
      window.__setMockPath('/app/chat-stop-nav-b');
      page.setStop(false);

      await sleep(2200);
      assert(page.sentMessages.length === 0, `Must not auto-submit into new conversation after navigation, got ${page.sentMessages.length}`);
      assert(!(page.editor.textContent || '').includes('nav-res'), 'Chips must not flush into new conversation');
      void adapter;
    }
  });

  // Test 18 (P2): Delayed Send button + newer result preemption must not cause both old & new submits to exit
  await runTest('Delayed Send button during preemption does not cause old and new submits to both exit', async () => {
    window.__setMockPath('/app/chat-delayed-send-preempt');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    await automationService.initialize();

    // Keep the Send button disabled until explicitly released (simulating late composer readiness)
    let releaseSendButton = false;
    const keepDisabled = () => {
      if (!releaseSendButton) {
        page.btn.disabled = true;
        page.btn.setAttribute('aria-disabled', 'true');
      }
    };
    page.editor.addEventListener('input', keepDisabled);
    keepDisabled();

    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '1', functionName: 'run_shell', result: '<function_result call_id="1">delayed-1</function_result>' },
      }),
    );

    // Wait until gen=1 has entered submitForm, flushed chip 1, and is polling for the delayed Send button
    const flushDeadline = Date.now() + 3000;
    while (Date.now() < flushDeadline && !(page.editor.textContent || '').includes('delayed-1')) {
      await sleep(50);
    }
    assert((page.editor.textContent || '').includes('delayed-1'), 'Gen 1 should have flushed chip 1 and be waiting on delayed Send button');

    // Preempt with Call 2 while gen=1 is still polling for the delayed Send button
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '2', functionName: 'run_shell', result: '<function_result call_id="2">delayed-2</function_result>' },
      }),
    );

    // Release the Send button 2200ms later (after gen=2 has started its submitForm wait)
    setTimeout(() => {
      releaseSendButton = true;
      page.btn.disabled = false;
      page.btn.removeAttribute('aria-disabled');
    }, 2200);

    const submitDeadline = Date.now() + 5500;
    while (Date.now() < submitDeadline && page.sentMessages.length === 0) {
      await sleep(80);
    }
    assert(page.sentMessages.length === 1, `Expected 1 combined send once delayed Send button appears, got ${page.sentMessages.length}`);
    assert(page.sentMessages[0].includes('delayed-1'), `Combined send missing delayed-1: ${page.sentMessages[0]}`);
    assert(page.sentMessages[0].includes('delayed-2'), `Combined send missing delayed-2: ${page.sentMessages[0]}`);
    void adapter;
  });

  // Test 19 (P2): 60s hard cap must never bypass an actively running result insertion
  await runTest('60s hard cap does not bypass an actively running auto-insert for a second result', async () => {
    window.__setMockPath('/app/chat-60s-cap-insert');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    await automationService.initialize();

    // Call 1 finishes and inserts immediately
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '1', functionName: 'run_shell', result: '<function_result call_id="1">cap-res-1</function_result>' },
      }),
    );
    await sleep(150);

    // Simulate a batch that has already been deferred past the 60s hard cap
    (automationService as any).submitDeferStart = Date.now() - 65000;

    // Give Call 2 a 1.3s autoInsertDelay so it is actively inserting right across Call 1's 1000ms check + 800ms settle
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoInsertDelay: 1.3 },
    }));
    await automationService.updateAutomationStateOnWindow();

    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '2', functionName: 'run_shell', result: '<function_result call_id="2">cap-res-2</function_result>' },
      }),
    );

    // While Call 2 is still in its 1.3s autoInsertDelay (past Call 1's 1000ms timer & >60s cap), must NOT submit yet
    await sleep(1100);
    assert(page.sentMessages.length === 0, `60s hard cap must not submit while Call 2 is still inserting, got ${page.sentMessages.length} sends`);

    // Wait for Call 2 to finish inserting and combined auto-submit to fire
    const deadline = Date.now() + 4500;
    while (Date.now() < deadline && page.sentMessages.length === 0) {
      await sleep(80);
    }
    assert(page.sentMessages.length === 1, `Expected 1 combined send after Call 2 finished inserting, got ${page.sentMessages.length}`);
    assert(page.sentMessages[0].includes('cap-res-1'), `Combined send missing cap-res-1: ${page.sentMessages[0]}`);
    assert(page.sentMessages[0].includes('cap-res-2'), `Combined send missing cap-res-2: ${page.sentMessages[0]}`);
    void adapter;
  });


  // Test 20 (Round-2 P1): Editing composer during the 300ms settle window after chip expansion must abort submit
  await runTest('User edit during 300ms post-chip-flush settle aborts auto-submit instead of sending edited draft', async () => {
    window.__setMockPath('/app/chat-flush-300ms-edit');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    await automationService.initialize();

    // Wait for flushBeforeSubmit to expand the chip into the editor, then immediately simulate a user edit
    // inside the 300ms settle window before submitForm proceeds to click Send.
    let editedDuringSettle = false;
    page.editor.addEventListener('input', () => {
      if (!editedDuringSettle && (page.editor.textContent || '').includes('flush-300ms-res-1')) {
        editedDuringSettle = true;
        setTimeout(() => {
          page.editor.textContent = (page.editor.textContent || '') + '\nUser extra note during 300ms';
          page.editor.dispatchEvent(new Event('input', { bubbles: true }));
        }, 80);
      }
    });

    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '1', functionName: 'run_shell', result: '<function_result call_id="1">flush-300ms-res-1</function_result>' },
      }),
    );

    await sleep(2800);
    assert(editedDuringSettle, 'Test setup error: chip flush never occurred');
    assert(page.sentMessages.length === 0, `Draft edited during 300ms chip flush settle must not be auto-sent, got ${page.sentMessages.length} sends`);
    assert((page.editor.textContent || '').includes('User extra note during 300ms'), 'User edit must remain intact in editor');

    // A sibling result arriving while the edited draft is still present must also not auto-send it
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '2', functionName: 'run_shell', result: '<function_result call_id="2">flush-300ms-res-2</function_result>' },
      }),
    );
    await sleep(2200);
    assert(page.sentMessages.length === 0, `Sibling call must not auto-send post-flush edited draft, got ${page.sentMessages.length} sends`);
    void adapter;
  });

  // Test 21 (Round-2 P1): Cancelled result from Conversation A must never leak into Conversation B
  await runTest('Cancelled result in conversation A does not leak into conversation B auto-submit', async () => {
    // Subcase A: Conversation A cancels after navigation, then Conversation B receives a result
    {
      window.__setMockPath('/app/chat-leak-a1');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      await automationService.initialize();

      page.setStop(true);
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '1', functionName: 'run_shell', result: '<function_result call_id="1">chat-A-secret</function_result>' },
        }),
      );
      await sleep(150);

      // Switch to Conversation B and let Conversation A timer observe navigation and cancel
      window.__setMockPath('/app/chat-leak-b1');
      page.setStop(false);
      await sleep(1400);
      assert(page.sentMessages.length === 0, 'Conversation A result must not send in Conversation B');

      // Now Conversation B receives its own result -> must send ONLY Conversation B result
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '2', functionName: 'run_shell', result: '<function_result call_id="2">chat-B-only</function_result>' },
        }),
      );
      const deadline = Date.now() + 3500;
      while (Date.now() < deadline && page.sentMessages.length === 0) {
        await sleep(80);
      }
      assert(page.sentMessages.length === 1, `Expected 1 send in Conversation B, got ${page.sentMessages.length}`);
      assert(page.sentMessages[0].includes('chat-B-only'), `Expected chat-B-only in send: ${page.sentMessages[0]}`);
      assert(!page.sentMessages[0].includes('chat-A-secret'), `Conversation A cancelled result leaked into Conversation B: ${page.sentMessages[0]}`);
      void adapter;
    }

    // Subcase B: Conversation B receives a result immediately after switching (before A timer fires)
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app/chat-leak-a2');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      await automationService.initialize();

      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '1', functionName: 'run_shell', result: '<function_result call_id="1">chat-A-early</function_result>' },
        }),
      );
      await sleep(150);
      window.__setMockPath('/app/chat-leak-b2');

      // Result B arrives right away before A timer fires
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '2', functionName: 'run_shell', result: '<function_result call_id="2">chat-B-early</function_result>' },
        }),
      );
      const deadline = Date.now() + 3500;
      while (Date.now() < deadline && page.sentMessages.length === 0) {
        await sleep(80);
      }
      assert(page.sentMessages.length === 1, `Expected 1 send in Conversation B (early switch), got ${page.sentMessages.length}`);
      assert(page.sentMessages[0].includes('chat-B-early'), `Expected chat-B-early: ${page.sentMessages[0]}`);
      assert(!page.sentMessages[0].includes('chat-A-early'), `Conversation A result leaked on early switch: ${page.sentMessages[0]}`);
      void adapter;
    }
  });

  // Test 22 (Round-2 P2): Snapshots must not be persisted while automation is off and block the next turn
  await runTest('Tool results while automation is disabled do not leave stale snapshot blocking next turn', async () => {
    window.__setMockPath('/app/chat-automation-off-snapshot');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    await automationService.initialize();

    // Turn autoInsert & autoSubmit OFF while editor contains an old draft
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoInsert: false, autoSubmit: false },
    }));
    await automationService.updateAutomationStateOnWindow();
    page.editor.textContent = 'Draft while automation is off';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));

    // Result 1 arrives while automation is disabled -> must NOT save a lingering snapshot
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '1', functionName: 'run_shell', result: '<function_result call_id="1">off-res-1</function_result>' },
      }),
    );
    await sleep(200);

    // Also test autoInsert=true, autoSubmit=false
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoInsert: true, autoSubmit: false },
    }));
    await automationService.updateAutomationStateOnWindow();
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '2', functionName: 'run_shell', result: '<function_result call_id="2">off-res-2</function_result>' },
      }),
    );
    await sleep(200);

    // User manually clears/sends the draft (so editor text differs from when automation was off) and re-enables automation
    inputChips.teardown();
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoInsert: true, autoSubmit: true },
    }));
    await automationService.updateAutomationStateOnWindow();

    // Next turn result must auto-submit normally instead of being blocked by a stale snapshot
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '3', functionName: 'run_shell', result: '<function_result call_id="3">next-turn-after-off</function_result>' },
      }),
    );
    const deadline = Date.now() + 3500;
    while (Date.now() < deadline && page.sentMessages.length === 0) {
      await sleep(80);
    }
    assert(page.sentMessages.length === 1, `Expected 1 auto-submit after re-enabling automation, got ${page.sentMessages.length}`);
    assert(page.sentMessages[0].includes('next-turn-after-off'), `Missing next-turn-after-off: ${page.sentMessages[0]}`);
    void adapter;
  });

  // Test 23 (Round-2 P2): Past 60s hard cap, actively executing second tool must still defer submit until it finishes
  await runTest('60s hard cap still waits for an actively executing second tool before auto-submitting', async () => {
    window.__setMockPath('/app/chat-60s-cap-running');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    await automationService.initialize();

    // Simulate Call 2 card currently executing in the DOM (.exec-running + __mcpExecPending)
    const runningBlock = document.createElement('div');
    runningBlock.className = 'function-block exec-running';
    runningBlock.setAttribute('data-block-id', 'block-running-2');
    document.body.appendChild(runningBlock);
    (window as any).__mcpExecPending = 1;

    // Call 1 finishes and inserts
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '1', functionName: 'run_shell', result: '<function_result call_id="1">long-exec-res-1</function_result>' },
      }),
    );
    await sleep(150);

    // Fast-forward batch deferral past the 60s hard cap
    (automationService as any).submitDeferStart = Date.now() - 65000;

    // Wait well past Call 1 baseDelay (1000ms) + settleDelay (800ms) while Call 2 is still executing
    await sleep(2200);
    assert(page.sentMessages.length === 0, `60s cap must not submit while Call 2 is actively executing, got ${page.sentMessages.length} sends`);

    // Call 2 finishes executing and dispatches its result
    runningBlock.classList.replace('exec-running', 'exec-success');
    (window as any).__mcpExecPending = 0;
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '2', functionName: 'run_shell', result: '<function_result call_id="2">long-exec-res-2</function_result>' },
      }),
    );

    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && page.sentMessages.length === 0) {
      await sleep(80);
    }
    assert(page.sentMessages.length === 1, `Expected 1 combined send once Call 2 finishes executing, got ${page.sentMessages.length}`);
    assert(page.sentMessages[0].includes('long-exec-res-1'), `Combined send missing long-exec-res-1: ${page.sentMessages[0]}`);
    assert(page.sentMessages[0].includes('long-exec-res-2'), `Combined send missing long-exec-res-2: ${page.sentMessages[0]}`);
    void adapter;
  });

  // Test 23b (v0.2.3 gate): past the 60s hard cap, only __mcpAutoExecScheduled or only
  // __mcpExecPending non-zero must still hold the batch; clearing that single flag releases
  // exactly one send containing both results.
  await runTest('Past 60s cap, only __mcpAutoExecScheduled or only __mcpExecPending still defers the second result until cleared', async () => {
    for (const flag of ['scheduled', 'pending'] as const) {
      inputChips.teardown();
      automationService.cleanup();
      (window as any).__mcpAutoExecScheduled = 0;
      (window as any).__mcpExecPending = 0;

      window.__setMockPath(`/app/chat-60s-cap-only-${flag}`);
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      await automationService.initialize();

      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: {
            callId: '1',
            functionName: 'run_shell',
            result: `<function_result call_id="1">only-${flag}-1</function_result>`,
          },
        }),
      );
      await sleep(150);

      // Simulate a batch deferred past the 60s hard cap, with only one in-flight flag still set.
      (automationService as any).submitDeferStart = Date.now() - 65000;
      if (flag === 'scheduled') (window as any).__mcpAutoExecScheduled = 1;
      else (window as any).__mcpExecPending = 1;

      const before = (automationService as any).getSubmitBatchBusyReasons();
      assert(
        before.scheduled === (flag === 'scheduled') && before.pending === (flag === 'pending'),
        `${flag}: only its own in-flight flag may be set: ${JSON.stringify(before)}`,
      );
      assert(
        before.running === false && before.inserting === false,
        `${flag}: no other in-flight work may be simulated: ${JSON.stringify(before)}`,
      );

      // Second result is not ready yet; the flag alone must still hold the batch past 60s.
      await sleep(2100);
      assert(
        page.sentMessages.length === 0,
        `${flag}: must not send before the second result is ready, got ${page.sentMessages.length}`,
      );

      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: {
            callId: '2',
            functionName: 'run_shell',
            result: `<function_result call_id="2">only-${flag}-2</function_result>`,
          },
        }),
      );
      await sleep(1300);
      assert(
        page.sentMessages.length === 0,
        `${flag}: second result ready while its flag is still set must not send, got ${page.sentMessages.length}`,
      );

      if (flag === 'scheduled') (window as any).__mcpAutoExecScheduled = 0;
      else (window as any).__mcpExecPending = 0;
      const after = (automationService as any).getSubmitBatchBusyReasons();
      assert(
        after.scheduled === false && after.pending === false,
        `${flag}: cleared flag must be reflected before releasing: ${JSON.stringify(after)}`,
      );

      const deadline = Date.now() + 4000;
      while (Date.now() < deadline && page.sentMessages.length === 0) await sleep(80);
      assert(
        page.sentMessages.length === 1,
        `${flag}: expected exactly one combined send after clearing, got ${page.sentMessages.length}`,
      );
      const sent = page.sentMessages[0];
      assert(
        sent.includes(`only-${flag}-1`) && sent.includes(`only-${flag}-2`),
        `${flag}: combined send missing a result: ${sent}`,
      );
      assert(
        (sent.match(/<function_result\b/g) || []).length === 2,
        `${flag}: combined send must carry exactly two result blocks: ${sent}`,
      );

      await sleep(1200);
      assert(page.sentMessages.length === 1, `${flag}: clearing must not produce a second send, got ${page.sentMessages.length}`);
      void adapter;
    }
  });

  // Test 24 (Round-3 P1): Tool started in Gemini conversation A must not auto-send into conversation B after switching mid-execution
  await runTest('Tool started in Gemini conversation A does not auto-send result into conversation B', async () => {
    window.__setMockPath('/app/chat-exec-switch-a');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    initializeGeminiTurnGate();
    resetGeminiTurnGateForTests();
    await automationService.initialize();

    // Arm Conversation A via real prompt submission
    page.editor.textContent = 'Run tool in chat A';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';

    let resolveToolA!: (val: string) => void;
    let toolACalled = false;
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: () => new Promise<string>(resolve => {
        toolACalled = true;
        resolveToolA = resolve;
      }),
    };

    const respA = document.createElement('model-response');
    const preA = makeJsonlPre('exec-a-1', 'run_shell', 71, 'echo from-chat-a');
    respA.appendChild(preA);
    document.body.appendChild(respA);
    assert(renderFunctionCall(preA, { current: false }), 'Card A must render');

    // Wait until auto-execute has actually invoked mcpClient.callTool in Conversation A
    const startDeadline = Date.now() + 2500;
    while (Date.now() < startDeadline && !toolACalled) {
      await sleep(50);
    }
    assert(toolACalled, 'Tool A should have started executing in Conversation A');

    // User switches to Conversation B while Tool A is still running
    window.__setMockPath('/app/chat-exec-switch-b');
    window.dispatchEvent(new Event('popstate'));

    // Now Tool A resolves
    resolveToolA('CHAT_A_INFLIGHT_RESULT');
    await sleep(2200);

    assert(page.sentMessages.length === 0, `Tool started in chat A must never auto-submit into chat B, got ${page.sentMessages.length} sends`);
    assert(!(page.editor.textContent || '').includes('CHAT_A_INFLIGHT_RESULT'), 'Chat A result must not be inserted into chat B editor');
    void adapter;
  });

  // Test 25 (Round-3 P2): First-turn formal ID allocation (/app -> /app/<id>) during autoInsertDelay or execution must not drop result
  await runTest('Gemini first-turn formal ID allocation (/app -> /app/<id>) preserves completed tool result', async () => {
    window.__setMockPath('/app');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    initializeGeminiTurnGate();
    resetGeminiTurnGateForTests();
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoInsertDelay: 0.45 },
    }));
    await automationService.initialize();
    await automationService.updateAutomationStateOnWindow();

    // Arm first turn on /app
    page.editor.textContent = 'First turn on /app';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';

    let toolResolved = false;
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async () => {
        await sleep(80);
        toolResolved = true;
        return 'GEMINI_FIRST_TURN_ID_OK';
      },
    };

    const resp = document.createElement('model-response');
    const pre = makeJsonlPre('first-turn-1', 'run_shell', 72, 'echo first-turn');
    resp.appendChild(pre);
    document.body.appendChild(resp);
    assert(renderFunctionCall(pre, { current: false }), 'First-turn card must render');

    // Wait for tool execution to finish on /app, then allocate formal chat ID during autoInsertDelay
    const resolveDeadline = Date.now() + 2500;
    while (Date.now() < resolveDeadline && !toolResolved) {
      await sleep(40);
    }
    assert(toolResolved, 'First-turn tool should have completed on /app');
    await sleep(120);
    window.__setMockPath('/app/formal-chat-id-777');
    window.dispatchEvent(new Event('popstate'));

    const sendDeadline = Date.now() + 4500;
    while (Date.now() < sendDeadline && page.sentMessages.length === 0) {
      await sleep(80);
    }
    assert(page.sentMessages.length === 1, `Expected 1 auto-submit after /app -> /app/<id> formal ID allocation, got ${page.sentMessages.length}`);
    assert(page.sentMessages[0].includes('GEMINI_FIRST_TURN_ID_OK'), `Missing GEMINI_FIRST_TURN_ID_OK: ${page.sentMessages[0]}`);
    void adapter;
  });

  // Test 26 (Round-4 P1): Actively opening an existing chat from /app must cancel /app tool delivery (unlike platform ID allocation)
  await runTest('Actively opening an existing chat from /app while a tool is running cancels old result delivery', async () => {
    // Subcase A: User clicks an in-page conversation link / history.pushState from /app -> /app/existing-1
    {
      window.__setMockPath('/app');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      initializeGeminiTurnGate();
      resetGeminiTurnGateForTests();
      await automationService.initialize();

      page.editor.textContent = 'Start task in new chat';
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';

      let resolveTool!: (v: string) => void;
      let toolStarted = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: () => new Promise<string>(resolve => {
          toolStarted = true;
          resolveTool = resolve;
        }),
      };

      const resp = document.createElement('model-response');
      const pre = makeJsonlPre('newchat-open-old-1', 'run_shell', 91, 'echo from-new-chat');
      resp.appendChild(pre);
      document.body.appendChild(resp);
      assert(renderFunctionCall(pre, { current: false }), 'New chat card must render');

      const startDeadline = Date.now() + 2500;
      while (Date.now() < startDeadline && !toolStarted) {
        await sleep(40);
      }
      assert(toolStarted, 'Tool should have started in /app');

      // User clicks sidebar link to open an existing chat
      const historyLink = document.createElement('a');
      historyLink.href = '/app/existing-1';
      historyLink.textContent = 'Existing chat 1';
      historyLink.addEventListener('click', e => {
        e.preventDefault();
        window.__setMockPath('/app/existing-1');
      });
      document.body.appendChild(historyLink);
      historyLink.click();

      resolveTool('NEW_CHAT_SHOULD_NOT_SEND_INTO_EXISTING');
      await sleep(1800);
      assert(page.sentMessages.length === 0, `Old /app result must not be auto-sent into /app/existing-1 via link click, got ${page.sentMessages.length}`);
      assert(!(page.editor.textContent || '').includes('NEW_CHAT_SHOULD_NOT_SEND_INTO_EXISTING'), 'Old result must not pollute existing chat editor');
      void adapter;
    }

    // Subcase B: Route switches /app -> /app/existing-2 via popstate and existing chat DOM replaces /app turn
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      initializeGeminiTurnGate();
      resetGeminiTurnGateForTests();
      await automationService.initialize();

      page.editor.textContent = 'Another task in /app';
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';

      let resolveTool!: (v: string) => void;
      let toolStarted = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: () => new Promise<string>(resolve => {
          toolStarted = true;
          resolveTool = resolve;
        }),
      };

      const resp = document.createElement('model-response');
      const pre = makeJsonlPre('newchat-open-old-2', 'run_shell', 92, 'echo from-new-chat-2');
      resp.appendChild(pre);
      document.body.appendChild(resp);
      assert(renderFunctionCall(pre, { current: false }), 'Card 2 must render');

      const startDeadline = Date.now() + 2500;
      while (Date.now() < startDeadline && !toolStarted) {
        await sleep(40);
      }
      assert(toolStarted, 'Tool 2 should start on /app');

      // Simulate popstate + DOM replacement to existing chat (even if popstate fires right before DOM swap)
      window.__setMockPath('/app/existing-2');
      window.dispatchEvent(new Event('popstate'));
      resp.remove();
      const histTurn = document.createElement('model-response');
      const histPre = makeJsonlPre('hist-existing-2', 'run_shell', 93, 'echo historical-in-existing-2');
      histTurn.appendChild(histPre);
      document.body.appendChild(histTurn);
      renderFunctionCall(histPre, { current: false });

      resolveTool('DOM_SWAP_SHOULD_NOT_SEND');
      await sleep(1800);
      assert(page.sentMessages.length === 0, `Old /app result must not be auto-sent after existing chat DOM swap, got ${page.sentMessages.length}`);
      void adapter;
    }
  });

  // Test 27 (Round-4 P1): Normal first-turn ID allocation (/app -> /app/<id>) must NOT clear draft edit protection
  await runTest('First-turn formal ID allocation (/app -> /app/<id>) preserves user draft edit protection', async () => {
    window.__setMockPath('/app');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    initializeGeminiTurnGate();
    resetGeminiTurnGateForTests();
    await automationService.initialize();

    // User submits first turn on /app
    page.editor.textContent = 'Run two tools';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';

    const resp = document.createElement('model-response');
    const pre = makeJsonlPre('draft-prot-1', 'run_shell', 94, 'echo one');
    resp.appendChild(pre);
    document.body.appendChild(resp);
    assert(renderFunctionCall(pre, { current: false }), 'Card must render on /app');

    page.setStop(true);
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '94', functionName: 'run_shell', result: '<function_result call_id="94">draft-prot-res-1</function_result>' },
      }),
    );
    await sleep(150);

    // User edits draft while waiting on Stop -> triggers draft protection
    page.editor.textContent = 'User edited draft on /app';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(150);
    page.setStop(false);
    await sleep(1100);
    assert(page.sentMessages.length === 0, 'Edited draft on /app must not auto-send');

    // Now platform allocates formal ID /app/formal-draft-999 while user draft is still in editor
    window.__setMockPath('/app/formal-draft-999');
    window.dispatchEvent(new Event('popstate'));
    await sleep(100);

    // Second result arrives after formal ID allocation -> draft protection MUST STILL HOLD!
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '95', functionName: 'run_shell', result: '<function_result call_id="95">draft-prot-res-2</function_result>' },
      }),
    );
    await sleep(2000);
    assert(page.sentMessages.length === 0, `Formal ID allocation must not unlock user draft protection, got ${page.sentMessages.length} sends`);
    assert(page.editor.textContent === 'User edited draft on /app', `User draft must remain untouched, got: ${page.editor.textContent}`);

    // Once user manually submits (clearing editor), next turn resumes normal auto-submit
    page.btn.click();
    assert(page.sentMessages.length === 1, 'Manual send should succeed');
    await sleep(100);
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '96', functionName: 'run_shell', result: '<function_result call_id="96">after-manual-ok</function_result>' },
      }),
    );
    const deadline = Date.now() + 3500;
    while (Date.now() < deadline && page.sentMessages.length < 2) {
      await sleep(80);
    }
    assert(page.sentMessages.length === 2, `Next turn after manual send should auto-submit, got ${page.sentMessages.length}`);
    assert(page.sentMessages[1].includes('after-manual-ok'), `Missing after-manual-ok: ${page.sentMessages[1]}`);
    void adapter;
  });

  // Test 28 (Round-4 P2): In-page link navigation A -> B -> A without popstate must still invalidate old tool execution
  await runTest('In-page link round trip A -> B -> A without popstate detects conversation switch', async () => {
    window.__setMockPath('/app/chat-roundtrip-a');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    initializeGeminiTurnGate();
    resetGeminiTurnGateForTests();
    await automationService.initialize();

    page.editor.textContent = 'Run tool in A';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';

    let resolveToolA!: (v: string) => void;
    let started = false;
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: () => new Promise<string>(resolve => {
        started = true;
        resolveToolA = resolve;
      }),
    };

    const respA = document.createElement('model-response');
    const preA = makeJsonlPre('roundtrip-a-1', 'run_shell', 97, 'echo chat-a');
    respA.appendChild(preA);
    document.body.appendChild(respA);
    assert(renderFunctionCall(preA, { current: false }), 'Card A must render');

    const startDeadline = Date.now() + 2500;
    while (Date.now() < startDeadline && !started) {
      await sleep(40);
    }
    assert(started, 'Tool A must start');

    // Click in-page links A -> B -> A (no popstate dispatched!)
    const linkToB = document.createElement('a');
    linkToB.href = '/app/chat-roundtrip-b';
    linkToB.addEventListener('click', e => {
      e.preventDefault();
      window.__setMockPath('/app/chat-roundtrip-b');
    });
    const linkToA = document.createElement('a');
    linkToA.href = '/app/chat-roundtrip-a';
    linkToA.addEventListener('click', e => {
      e.preventDefault();
      window.__setMockPath('/app/chat-roundtrip-a');
    });
    document.body.append(linkToB, linkToA);

    linkToB.click();
    linkToA.click();

    resolveToolA('ROUNDTRIP_ABA_LEAK');
    await sleep(1800);
    assert(page.sentMessages.length === 0, `A -> B -> A via in-page links must cancel auto-submit, got ${page.sentMessages.length} sends`);
    assert(!(page.editor.textContent || '').includes('ROUNDTRIP_ABA_LEAK'), 'A -> B -> A must not insert stale result back into editor');
    void adapter;
  });

  // Test 29 (Bug 1 regression): Page-initiated history.pushState first-turn ID allocation preserves result, while button-clicked pushState cancels it
  await runTest('First-turn formal ID allocation via history.pushState preserves result while button-clicked pushState cancels it', async () => {
    // Subcase A: Page framework asynchronously calls history.pushState during tool execution / autoInsertDelay
    {
      window.__setMockPath('/app');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      initializeGeminiTurnGate();
      resetGeminiTurnGateForTests();
      useUIStore.setState(state => ({
        ...state,
        preferences: { ...state.preferences, autoInsertDelay: 0.35 },
      }));
      await automationService.initialize();
      await automationService.updateAutomationStateOnWindow();
      page.editor.textContent = 'First turn via pushState';
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';
      let toolResolved = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async () => {
          await sleep(80);
          toolResolved = true;
          return 'GEMINI_PUSHSTATE_FIRST_TURN_OK';
        },
      };
      const resp = document.createElement('model-response');
      const pre = makeJsonlPre('first-turn-pushstate-1', 'run_shell', 98, 'echo pushstate-ok');
      resp.appendChild(pre);
      document.body.appendChild(resp);
      assert(renderFunctionCall(pre, { current: false }), 'First-turn pushState card must render');
      const resolveDeadline = Date.now() + 2500;
      while (Date.now() < resolveDeadline && !toolResolved) {
        await sleep(40);
      }
      assert(toolResolved, 'First-turn tool should resolve on /app');
      await sleep(80);
      window.history.pushState({}, '', '/app/formal-pushstate-888');
      const sendDeadline = Date.now() + 4500;
      while (Date.now() < sendDeadline && page.sentMessages.length === 0) {
        await sleep(80);
      }
      assert(page.sentMessages.length === 1, `Expected 1 auto-submit after history.pushState first-turn ID allocation, got ${page.sentMessages.length}`);
      assert(page.sentMessages[0].includes('GEMINI_PUSHSTATE_FIRST_TURN_OK'), `Missing GEMINI_PUSHSTATE_FIRST_TURN_OK: ${page.sentMessages[0]}`);
      void adapter;
    }
    // Subcase B: User clicks a non-nav button that synchronously calls history.pushState to switch chats -> must cancel old result
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      initializeGeminiTurnGate();
      resetGeminiTurnGateForTests();
      await automationService.initialize();
      page.editor.textContent = 'Start task then click non-nav switch button';
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';
      let resolveTool!: (v: string) => void;
      let started = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: () => new Promise<string>(resolve => {
          started = true;
          resolveTool = resolve;
        }),
      };
      const resp = document.createElement('model-response');
      const pre = makeJsonlPre('pushstate-btn-cancel-1', 'run_shell', 99, 'echo cancel-me');
      resp.appendChild(pre);
      document.body.appendChild(resp);
      assert(renderFunctionCall(pre, { current: false }), 'Card must render before button pushState');
      const startDeadline = Date.now() + 2500;
      while (Date.now() < startDeadline && !started) {
        await sleep(40);
      }
      assert(started, 'Tool should start on /app');
      const switchBtn = document.createElement('button');
      switchBtn.textContent = 'Open existing chat';
      switchBtn.addEventListener('click', () => {
        window.history.pushState({}, '', '/app/existing-pushstate-2');
      });
      document.body.appendChild(switchBtn);
      switchBtn.click();
      resolveTool('BUTTON_PUSHSTATE_SHOULD_CANCEL');
      await sleep(1600);
      assert(page.sentMessages.length === 0, `Button-clicked pushState must cancel old /app result, got ${page.sentMessages.length}`);
      assert(!(page.editor.textContent || '').includes('BUTTON_PUSHSTATE_SHOULD_CANCEL'), 'Cancelled result must not enter editor');
      void adapter;
    }
    // Subcase C: Button click calls event.stopPropagation() then synchronously calls history.pushState -> must cancel old result
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      initializeGeminiTurnGate();
      resetGeminiTurnGateForTests();
      await automationService.initialize();
      page.editor.textContent = 'Start task then click stopPropagation pushState button';
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';
      let resolveTool!: (v: string) => void;
      let started = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: () => new Promise<string>(resolve => {
          started = true;
          resolveTool = resolve;
        }),
      };
      const resp = document.createElement('model-response');
      const pre = makeJsonlPre('pushstate-stop-prop-cancel-1', 'run_shell', 100, 'echo cancel-stop-prop');
      resp.appendChild(pre);
      document.body.appendChild(resp);
      assert(renderFunctionCall(pre, { current: false }), 'Card must render before stopPropagation pushState');
      const startDeadline = Date.now() + 2500;
      while (Date.now() < startDeadline && !started) {
        await sleep(40);
      }
      assert(started, 'Tool should start on /app before stopPropagation click');
      const switchBtn = document.createElement('button');
      switchBtn.textContent = 'Open existing chat (stopPropagation)';
      switchBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        window.history.pushState({}, '', '/app/existing-stop-prop-3');
      });
      document.body.appendChild(switchBtn);
      switchBtn.click();
      resolveTool('STOP_PROP_PUSHSTATE_SHOULD_CANCEL');
      await sleep(1600);
      assert(page.sentMessages.length === 0, `stopPropagation + pushState must cancel old /app result, got ${page.sentMessages.length}`);
      assert(!(page.editor.textContent || '').includes('STOP_PROP_PUSHSTATE_SHOULD_CANCEL'), 'stopPropagation cancelled result must not enter editor');
      void adapter;
    }
    // Subcase D: Simulate Chrome Isolated World where Main World pushState bypasses wrapHistoryMethod while stopPropagation blocks onClickBubble
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      initializeGeminiTurnGate();
      resetGeminiTurnGateForTests();
      await automationService.initialize();
      page.editor.textContent = 'Start task then simulate Main World pushState with stopPropagation';
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';
      let resolveTool!: (v: string) => void;
      let started = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: () => new Promise<string>(resolve => {
          started = true;
          resolveTool = resolve;
        }),
      };
      const resp = document.createElement('model-response');
      const pre = makeJsonlPre('pushstate-isolated-stop-prop-1', 'run_shell', 101, 'echo cancel-isolated-stop-prop');
      resp.appendChild(pre);
      document.body.appendChild(resp);
      assert(renderFunctionCall(pre, { current: false }), 'Card must render before isolated-world stopPropagation pushState');
      const startDeadline = Date.now() + 2500;
      while (Date.now() < startDeadline && !started) {
        await sleep(40);
      }
      assert(started, 'Tool should start on /app before isolated-world stopPropagation click');
      const switchBtn = document.createElement('button');
      switchBtn.textContent = 'Open existing chat (Main World + stopPropagation)';
      switchBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        window.__setMockPath('/app/existing-isolated-stop-prop-4');
      });
      document.body.appendChild(switchBtn);
      switchBtn.click();
      resolveTool('ISOLATED_STOP_PROP_SHOULD_CANCEL');
      await sleep(1600);
      assert(page.sentMessages.length === 0, `Isolated-world stopPropagation route change must cancel old /app result, got ${page.sentMessages.length}`);
      assert(!(page.editor.textContent || '').includes('ISOLATED_STOP_PROP_SHOULD_CANCEL'), 'Isolated-world stopPropagation cancelled result must not enter editor');
      void adapter;
    }
    // Subcase E: Non-nav button with stopPropagation that does NOT change route must clean up activeClickState so later platform pushState still preserves first-turn result
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      initializeGeminiTurnGate();
      resetGeminiTurnGateForTests();
      useUIStore.setState(state => ({
        ...state,
        preferences: { ...state.preferences, autoInsertDelay: 0.35 },
      }));
      await automationService.initialize();
      await automationService.updateAutomationStateOnWindow();
      page.editor.textContent = 'First turn with unrelated stopPropagation button click before platform pushState';
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';
      let toolResolved = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async () => {
          await sleep(80);
          toolResolved = true;
          return 'GEMINI_STOP_PROP_NO_NAV_PRESERVED';
        },
      };
      const resp = document.createElement('model-response');
      const pre = makeJsonlPre('stop-prop-no-nav-1', 'run_shell', 102, 'echo preserve-after-no-nav');
      resp.appendChild(pre);
      document.body.appendChild(resp);
      assert(renderFunctionCall(pre, { current: false }), 'Card must render before unrelated stopPropagation click');
      const resolveDeadline = Date.now() + 2500;
      while (Date.now() < resolveDeadline && !toolResolved) {
        await sleep(40);
      }
      assert(toolResolved, 'First-turn tool should resolve on /app');
      const nonNavBtn = document.createElement('button');
      nonNavBtn.textContent = 'Toggle panel';
      nonNavBtn.addEventListener('click', (e) => {
        e.stopPropagation();
      });
      document.body.appendChild(nonNavBtn);
      nonNavBtn.click();
      await sleep(80);
      window.history.pushState({}, '', '/app/formal-after-non-nav-stop-prop-5');
      const sendDeadline = Date.now() + 4500;
      while (Date.now() < sendDeadline && page.sentMessages.length === 0) {
        await sleep(80);
      }
      assert(page.sentMessages.length === 1, `Expected 1 auto-submit after unrelated stopPropagation click + platform pushState, got ${page.sentMessages.length}`);
      assert(page.sentMessages[0].includes('GEMINI_STOP_PROP_NO_NAV_PRESERVED'), `Missing GEMINI_STOP_PROP_NO_NAV_PRESERVED: ${page.sentMessages[0]}`);
      void adapter;
    }
  });

  // Test 30: Expanding Gemini sidebar before or after first-turn migration (URL unchanged) must not cancel tool result delivery
  await runTest('Expanding Gemini sidebar before or after first-turn migration preserves tool result while opening a sidebar chat cancels it', async () => {
    // Subcase A: After /app -> /app/<id> migration, clicking sidebar toggle inside <nav> (URL unchanged) preserves auto-submit
    {
      window.__setMockPath('/app');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      initializeGeminiTurnGate();
      resetGeminiTurnGateForTests();
      useUIStore.setState(state => ({
        ...state,
        preferences: { ...state.preferences, autoInsertDelay: 0.4 },
      }));
      await automationService.initialize();
      await automationService.updateAutomationStateOnWindow();

      const nav = document.createElement('nav');
      const expandBtn = document.createElement('button');
      expandBtn.setAttribute('aria-label', 'Main menu');
      expandBtn.setAttribute('aria-expanded', 'false');
      expandBtn.textContent = 'Menu';
      expandBtn.addEventListener('click', () => {
        expandBtn.setAttribute('aria-expanded', 'true');
      });
      nav.appendChild(expandBtn);
      document.body.appendChild(nav);

      page.editor.textContent = 'Run tool then expand sidebar after migration';
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';

      let toolResolved = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async () => {
          await sleep(80);
          toolResolved = true;
          return 'GEMINI_SIDEBAR_POST_MIGRATE_OK';
        },
      };

      const resp = document.createElement('model-response');
      const pre = makeJsonlPre('sidebar-post-migrate-1', 'run_shell', 103, 'echo sidebar-post');
      resp.appendChild(pre);
      document.body.appendChild(resp);
      assert(renderFunctionCall(pre, { current: false }), 'Post-migrate sidebar card must render');

      const resolveDeadline = Date.now() + 2500;
      while (Date.now() < resolveDeadline && !toolResolved) {
        await sleep(40);
      }
      assert(toolResolved, 'Tool should complete on /app');

      // Platform allocates formal ID, then user expands sidebar while URL stays on the same chat
      window.history.pushState({}, '', '/app/formal-sidebar-post-1');
      await sleep(50);
      expandBtn.click();

      const sendDeadline = Date.now() + 4500;
      while (Date.now() < sendDeadline && page.sentMessages.length === 0) {
        await sleep(80);
      }
      assert(page.sentMessages.length === 1, `Expanding sidebar after migration must keep 1 auto-submit, got ${page.sentMessages.length}`);
      assert(page.sentMessages[0].includes('GEMINI_SIDEBAR_POST_MIGRATE_OK'), `Missing GEMINI_SIDEBAR_POST_MIGRATE_OK: ${page.sentMessages[0]}`);
      void adapter;
    }

    // Subcase B: Clicking sidebar toggle inside <aside> BEFORE /app -> /app/<id> migration (URL unchanged) preserves auto-submit
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      initializeGeminiTurnGate();
      resetGeminiTurnGateForTests();
      useUIStore.setState(state => ({
        ...state,
        preferences: { ...state.preferences, autoInsertDelay: 0.4 },
      }));
      await automationService.initialize();
      await automationService.updateAutomationStateOnWindow();

      const aside = document.createElement('aside');
      const expandBtn = document.createElement('button');
      expandBtn.setAttribute('aria-label', 'Expand sidebar');
      expandBtn.textContent = 'Expand';
      expandBtn.addEventListener('click', (event) => {
        event.stopPropagation();
      });
      aside.appendChild(expandBtn);
      document.body.appendChild(aside);

      page.editor.textContent = 'Run tool and expand sidebar before migration';
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';

      let toolResolved = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async () => {
          await sleep(80);
          toolResolved = true;
          return 'GEMINI_SIDEBAR_PRE_MIGRATE_OK';
        },
      };

      const resp = document.createElement('model-response');
      const pre = makeJsonlPre('sidebar-pre-migrate-1', 'run_shell', 104, 'echo sidebar-pre');
      resp.appendChild(pre);
      document.body.appendChild(resp);
      assert(renderFunctionCall(pre, { current: false }), 'Pre-migrate sidebar card must render');

      const resolveDeadline = Date.now() + 2500;
      while (Date.now() < resolveDeadline && !toolResolved) {
        await sleep(40);
      }
      assert(toolResolved, 'Tool should complete on /app before sidebar click');

      // User expands sidebar with stopPropagation (URL unchanged), while platform allocates formal ID in the same turn via microtask
      expandBtn.click();
      queueMicrotask(() => window.history.pushState({}, '', '/app/formal-sidebar-pre-2'));

      const sendDeadline = Date.now() + 4500;
      while (Date.now() < sendDeadline && page.sentMessages.length === 0) {
        await sleep(80);
      }
      assert(page.sentMessages.length === 1, `Expanding sidebar before migration must keep 1 auto-submit, got ${page.sentMessages.length}`);
      assert(page.sentMessages[0].includes('GEMINI_SIDEBAR_PRE_MIGRATE_OK'), `Missing GEMINI_SIDEBAR_PRE_MIGRATE_OK: ${page.sentMessages[0]}`);
      void adapter;
    }

    // Subcase C: Clicking a genuine history conversation item inside <aside> that switches route cancels stale result
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      initializeGeminiTurnGate();
      resetGeminiTurnGateForTests();
      await automationService.initialize();

      const aside = document.createElement('aside');
      const histItem = document.createElement('button');
      histItem.setAttribute('role', 'listitem');
      histItem.setAttribute('data-test-id', 'conversation-old-9');
      histItem.textContent = 'Old chat';
      histItem.addEventListener('click', () => {
        window.history.pushState({}, '', '/app/existing-from-sidebar-9');
      });
      aside.appendChild(histItem);
      document.body.appendChild(aside);

      page.editor.textContent = 'Run tool then click sidebar history item';
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';

      let resolveTool!: (v: string) => void;
      let started = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: () => new Promise<string>(resolve => {
          started = true;
          resolveTool = resolve;
        }),
      };

      const resp = document.createElement('model-response');
      const pre = makeJsonlPre('sidebar-hist-switch-1', 'run_shell', 105, 'echo cancel-sidebar-hist');
      resp.appendChild(pre);
      document.body.appendChild(resp);
      assert(renderFunctionCall(pre, { current: false }), 'Sidebar history switch card must render');

      const startDeadline = Date.now() + 2500;
      while (Date.now() < startDeadline && !started) {
        await sleep(40);
      }
      assert(started, 'Tool should start before clicking sidebar history item');

      histItem.click();
      resolveTool('SIDEBAR_HISTORY_SWITCH_SHOULD_CANCEL');
      await sleep(1600);
      assert(page.sentMessages.length === 0, `Clicking sidebar history chat must cancel stale submit, got ${page.sentMessages.length}`);
      assert(!(page.editor.textContent || '').includes('SIDEBAR_HISTORY_SWITCH_SHOULD_CANCEL'), 'Cancelled result must not enter editor');
      void adapter;
    }

    // Subcase D: Clicking a history conversation button whose aria-label/test-id/aria-pressed looks like a sidebar toggle must still cancel stale result
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      initializeGeminiTurnGate();
      resetGeminiTurnGateForTests();
      await automationService.initialize();

      const aside = document.createElement('aside');
      const histItem = document.createElement('button');
      histItem.setAttribute('role', 'listitem');
      histItem.setAttribute('data-test-id', 'side-nav-conversation-10');
      histItem.setAttribute('aria-label', 'Expand sidebar');
      histItem.setAttribute('aria-pressed', 'false');
      histItem.setAttribute('aria-controls', 'chat-panel');
      histItem.textContent = 'Expand sidebar';
      histItem.addEventListener('click', (event) => {
        event.stopPropagation();
        window.history.pushState({}, '', '/app/existing-toggle-titled-chat-10');
      });
      aside.appendChild(histItem);
      document.body.appendChild(aside);

      page.editor.textContent = 'Run tool then click toggle-titled sidebar history item';
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';

      let resolveTool!: (v: string) => void;
      let started = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: () => new Promise<string>(resolve => {
          started = true;
          resolveTool = resolve;
        }),
      };

      const resp = document.createElement('model-response');
      const pre = makeJsonlPre('sidebar-hist-toggle-title-1', 'run_shell', 106, 'echo cancel-toggle-titled-hist');
      resp.appendChild(pre);
      document.body.appendChild(resp);
      assert(renderFunctionCall(pre, { current: false }), 'Toggle-titled sidebar history card must render');

      const startDeadline = Date.now() + 2500;
      while (Date.now() < startDeadline && !started) {
        await sleep(40);
      }
      assert(started, 'Tool should start before clicking toggle-titled sidebar history item');

      histItem.click();
      resolveTool('TOGGLE_TITLED_HISTORY_SWITCH_SHOULD_CANCEL');
      await sleep(1600);
      assert(page.sentMessages.length === 0, `Clicking toggle-titled sidebar history chat must cancel stale submit, got ${page.sentMessages.length}`);
      assert(!(page.editor.textContent || '').includes('TOGGLE_TITLED_HISTORY_SWITCH_SHOULD_CANCEL'), 'Cancelled toggle-titled result must not enter editor');
      void adapter;
    }
  });


  // Test 23: Light page + dark code-block container must theme the function card dark
  await runTest('Light page with dark code-block container renders function card theme-dark with readable contrast', async () => {
    document.body.innerHTML = '';
    ensureCardStyles();
    setPageBackground('rgb(255, 255, 255)', 'rgb(32, 33, 36)');

    try {
      const codeBlock = document.createElement('div');
      codeBlock.className = 'code-block';
      codeBlock.style.background = 'rgb(30, 31, 32)';
      codeBlock.style.color = 'rgb(232, 234, 237)';
      const pre = makeJsonlPre('theme-dark-container-1', 'webcodex.run_process', 71, 'echo theme');
      codeBlock.appendChild(pre);
      document.body.appendChild(codeBlock);

      assert(renderFunctionCall(pre, { current: false }) === true, 'Dark-container card must render');

      const card = document.querySelector<HTMLElement>('.function-block[data-block-id="theme-dark-container-1"]');
      assert(card !== null, 'Dark-container card must exist');
      assert(card!.classList.contains('theme-dark'), `Card on dark code block must be theme-dark, got ${card!.className}`);
      assert(card!.getAttribute('data-theme') === 'dark', 'data-theme must be dark');

      const nameText = card!.querySelector<HTMLElement>('.function-name-text');
      assert(nameText !== null, 'Function name must render');
      assert(
        brightnessOf(getComputedStyle(nameText!).color) > 180,
        `Function name must be light on dark surface, got ${getComputedStyle(nameText!).color}`,
      );

      const runButton = card!.querySelector<HTMLElement>('.execute-button');
      assert(runButton !== null, 'Run button must render');
      const buttonBg = brightnessOf(getComputedStyle(runButton!).backgroundColor);
      const buttonText = brightnessOf(getComputedStyle(runButton!).color);
      assert(buttonBg > 200, `Run button must have a light fill on dark surface, got brightness ${buttonBg}`);
      assert(buttonText < 80, `Run button label must be dark on its light fill, got brightness ${buttonText}`);

      // Execute once so the result summary (结果 · N字符 · t) renders and inherits the card theme.
      (window as any).__mcpAutomationState = {
        autoExecute: false,
        autoInsert: false,
        autoSubmit: false,
        autoDiscovery: false,
      };
      (window as any).mcpClient = { isReady: () => true, callTool: async () => 'ok' };
      card!.querySelector<HTMLButtonElement>('.execute-button')!.click();
      await sleep(120);

      const resultMeta = card!.querySelector<HTMLElement>('.result-meta');
      assert(resultMeta !== null, 'Result summary must render after execution');
      assert(
        brightnessOf(getComputedStyle(resultMeta!).color) > 150,
        `Result summary must stay readable on dark surface, got ${getComputedStyle(resultMeta!).color}`,
      );
    } finally {
      resetPageBackground();
      delete (window as any).mcpClient;
      delete (window as any).__mcpAutomationState;
    }
  });

  // Test 24: Light page + light user bubble must keep Tool result / MCP Reminder cards light-themed
  await runTest('Light page user bubble renders Tool result and MCP Reminder theme-light with dark text', async () => {
    document.body.innerHTML = '';
    ensureCardStyles();
    setPageBackground('rgb(255, 255, 255)', 'rgb(32, 33, 36)');

    try {
      const bubble = document.createElement('user-query');
      bubble.style.background = 'rgb(240, 244, 249)';

      const toolResult = document.createElement('div');
      toolResult.className = 'query-content';
      toolResult.textContent = '<function_result call_id="7">tool output</function_result>';
      const reminder = document.createElement('div');
      reminder.className = 'query-content';
      reminder.textContent = '[MCP SuperAssistant reminder]\nEmit raw calls.';
      bubble.append(toolResult, reminder);
      document.body.appendChild(bubble);

      assert(renderFunctionResult(toolResult, { current: false }) === true, 'Tool result must render');
      const resultCard = bubble.querySelector<HTMLElement>('.function-result-container');
      assert(resultCard !== null, 'Tool result card must exist');
      assert(
        resultCard!.classList.contains('theme-light'),
        `Tool result on light bubble must stay theme-light, got ${resultCard!.className}`,
      );
      assert(
        brightnessOf(getComputedStyle(resultCard!).color) < 120,
        `Tool result text must be dark on light bubble, got ${getComputedStyle(resultCard!).color}`,
      );

      assert(renderFunctionResult(reminder, { current: false }) === true, 'MCP Reminder must render');
      const reminderCard = bubble.querySelector<HTMLElement>('.system-message-container');
      assert(reminderCard !== null, 'MCP Reminder card must exist');
      assert(
        reminderCard!.classList.contains('theme-light'),
        `MCP Reminder on light bubble must stay theme-light, got ${reminderCard!.className}`,
      );
      assert(
        brightnessOf(getComputedStyle(reminderCard!).color) < 120,
        `MCP Reminder text must be dark on light bubble, got ${getComputedStyle(reminderCard!).color}`,
      );

      // Transparent user bubble over the white document body also resolves light.
      const transparentHost = document.createElement('div');
      transparentHost.className = 'query-content';
      transparentHost.textContent = '<function_result call_id="8">second output</function_result>';
      document.body.appendChild(transparentHost);
      assert(renderFunctionResult(transparentHost, { current: false }) === true, 'Transparent-host result must render');
      const transparentCard = transparentHost.querySelector<HTMLElement>('.function-result-container');
      assert(
        transparentCard !== null && transparentCard.classList.contains('theme-light'),
        `Result over transparent bubble/white body must be theme-light, got ${transparentCard?.className}`,
      );
    } finally {
      resetPageBackground();
    }
  });

  // Test 25: Dark document body keeps cards dark, with or without a dark local container
  await runTest('Dark document body renders cards theme-dark', async () => {
    document.body.innerHTML = '';
    ensureCardStyles();
    setPageBackground('rgb(19, 19, 20)', 'rgb(232, 234, 237)');

    try {
      const response = document.createElement('model-response');
      const pre = makeJsonlPre('theme-dark-page-1', 'run_shell', 72, 'echo dark page');
      response.appendChild(pre);
      document.body.appendChild(response);

      assert(renderFunctionCall(pre, { current: false }) === true, 'Dark-page card must render');
      const card = document.querySelector<HTMLElement>('.function-block[data-block-id="theme-dark-page-1"]');
      assert(card !== null, 'Dark-page card must exist');
      assert(card!.classList.contains('theme-dark'), `Dark page card must be theme-dark, got ${card!.className}`);
      assert(
        brightnessOf(getComputedStyle(card!.querySelector('.function-name-text')!).color) > 180,
        'Dark page card text must be light',
      );
    } finally {
      resetPageBackground();
    }
  });

  // Test 26: Dynamic theme changes re-resolve every card against its current surface
  await runTest('Dynamic theme toggles update tool, Tool result and MCP Reminder cards without losing dark-container contrast', async () => {
    document.body.innerHTML = '';
    ensureCardStyles();
    setPageBackground('rgb(255, 255, 255)', 'rgb(32, 33, 36)');
    const previousTheme = document.body.getAttribute('data-theme');
    document.body.setAttribute('data-theme', 'light');

    try {
      const codeBlock = document.createElement('div');
      codeBlock.className = 'code-block';
      codeBlock.style.background = 'rgb(30, 31, 32)';
      const pre = makeJsonlPre('theme-dynamic-1', 'run_shell', 73, 'echo toggle');
      codeBlock.appendChild(pre);
      document.body.appendChild(codeBlock);

      const bubble = document.createElement('user-query');
      bubble.style.background = 'rgb(240, 244, 249)';
      const toolResult = document.createElement('div');
      toolResult.textContent = '<function_result call_id="9">stored output</function_result>';
      const reminder = document.createElement('div');
      reminder.textContent = '[MCP SuperAssistant reminder]\nEmit raw calls.';
      bubble.append(toolResult, reminder);
      document.body.appendChild(bubble);

      assert(renderFunctionCall(pre, { current: false }) === true, 'Dynamic card must render');
      assert(renderFunctionResult(toolResult, { current: false }) === true, 'Dynamic Tool result must render');
      assert(renderFunctionResult(reminder, { current: false }) === true, 'Dynamic MCP Reminder must render');

      const card = document.querySelector<HTMLElement>('.function-block[data-block-id="theme-dynamic-1"]');
      const resultCard = bubble.querySelector<HTMLElement>('.function-result-container');
      const reminderCard = bubble.querySelector<HTMLElement>('.system-message-container');
      assert(card !== null, 'Dynamic card must exist');
      assert(resultCard !== null && reminderCard !== null, 'Dynamic result/reminder cards must exist');

      const expectTheme = async (toolTheme: string, messageTheme: string) => {
        const cards = [card!, resultCard!, reminderCard!];
        const expected = [toolTheme, messageTheme, messageTheme].join(',');
        const actual = () => cards.map(element => element.dataset.theme).join(',');
        const deadline = performance.now() + 2000;
        while (actual() !== expected && performance.now() < deadline) await sleep(40);
        assert(actual() === expected, `Expected tool/result/reminder themes ${expected}, got ${actual()}`);
      };

      await expectTheme('dark', 'light');

      // Change the host theme and let the production observer update the mounted cards.
      document.body.setAttribute('data-theme', 'dark');
      document.body.style.background = 'rgb(19, 19, 20)';
      document.body.style.color = 'rgb(232, 234, 237)';
      bubble.style.background = 'rgb(40, 42, 45)';
      await expectTheme('dark', 'dark');

      // Page back to light: container light for the call card, bubble light for the folded cards.
      document.body.setAttribute('data-theme', 'light');
      document.body.style.background = 'rgb(255, 255, 255)';
      document.body.style.color = 'rgb(32, 33, 36)';
      codeBlock.style.background = 'rgb(245, 246, 248)';
      bubble.style.background = 'rgb(240, 244, 249)';
      await expectTheme('light', 'light');

      // The bubble stays light while the page and code container switch to dark.
      document.body.setAttribute('data-theme', 'dark');
      document.body.style.background = 'rgb(19, 19, 20)';
      document.body.style.color = 'rgb(232, 234, 237)';
      codeBlock.style.background = 'rgb(30, 31, 32)';
      await expectTheme('dark', 'light');
    } finally {
      if (previousTheme === null) document.body.removeAttribute('data-theme');
      else document.body.setAttribute('data-theme', previousTheme);
      resetPageBackground();
    }
  });

  // Test 27: The card follows its mount parent, not the hidden <pre>'s own background
  await runTest('Card theme resolves from mount parent instead of hidden pre background', async () => {
    document.body.innerHTML = '';
    ensureCardStyles();
    setPageBackground('rgb(255, 255, 255)', 'rgb(32, 33, 36)');

    try {
      const lightHost = document.createElement('div');
      lightHost.className = 'model-response-segment';
      const darkPre = makeJsonlPre('mount-surface-light-1', 'run_shell', 74, 'echo light parent');
      darkPre.style.background = 'rgb(30, 31, 32)';
      lightHost.appendChild(darkPre);
      document.body.appendChild(lightHost);

      assert(renderFunctionCall(darkPre, { current: false }) === true, 'Light-parent card must render');
      const lightCard = document.querySelector<HTMLElement>('.function-block[data-block-id="mount-surface-light-1"]');
      assert(lightCard !== null, 'Light-parent card must exist');
      assert(
        lightCard!.classList.contains('theme-light'),
        `Dark <pre> in a light parent must mount theme-light, got ${lightCard!.className}`,
      );
      assert(
        brightnessOf(getComputedStyle(lightCard!.querySelector('.function-name-text')!).color) < 120,
        `Light-parent card text must be dark, got ${getComputedStyle(lightCard!.querySelector('.function-name-text')!).color}`,
      );

      const darkHost = document.createElement('div');
      darkHost.style.background = 'rgb(30, 31, 32)';
      const lightPre = makeJsonlPre('mount-surface-dark-1', 'run_shell', 75, 'echo dark parent');
      lightPre.style.background = 'rgb(255, 255, 255)';
      darkHost.appendChild(lightPre);
      document.body.appendChild(darkHost);

      assert(renderFunctionCall(lightPre, { current: false }) === true, 'Dark-parent card must render');
      const darkCard = document.querySelector<HTMLElement>('.function-block[data-block-id="mount-surface-dark-1"]');
      assert(darkCard !== null, 'Dark-parent card must exist');
      assert(
        darkCard!.classList.contains('theme-dark'),
        `Light <pre> in a dark parent must mount theme-dark, got ${darkCard!.className}`,
      );
      assert(
        brightnessOf(getComputedStyle(darkCard!.querySelector('.function-name-text')!).color) > 180,
        'Dark-parent card text must be light',
      );
    } finally {
      resetPageBackground();
    }
  });

  // Test 28: CSS Color 4 ancestor backgrounds (color(srgb ...) / color-mix) resolve correctly
  await runTest('color(srgb) and color-mix ancestor backgrounds resolve to the right card theme', async () => {
    document.body.innerHTML = '';
    ensureCardStyles();
    setPageBackground('rgb(255, 255, 255)', 'rgb(32, 33, 36)');

    try {
      const srgbHost = document.createElement('div');
      srgbHost.className = 'code-block';
      srgbHost.style.background = 'color(srgb 0.12 0.12 0.125)';
      const srgbPre = makeJsonlPre('srgb-theme-1', 'run_shell', 76, 'echo srgb');
      srgbHost.appendChild(srgbPre);
      document.body.appendChild(srgbHost);

      assert(getComputedStyle(srgbHost).backgroundColor.startsWith('color(srgb'), `Chrome must serialize as color(srgb ...), got ${getComputedStyle(srgbHost).backgroundColor}`);
      assert(renderFunctionCall(srgbPre, { current: false }) === true, 'color(srgb) card must render');
      const srgbCard = document.querySelector<HTMLElement>('.function-block[data-block-id="srgb-theme-1"]');
      assert(srgbCard !== null && srgbCard.classList.contains('theme-dark'), `color(srgb) dark host must be theme-dark, got ${srgbCard?.className}`);
      assert(
        brightnessOf(getComputedStyle(srgbCard!.querySelector('.function-name-text')!).color) > 180,
        'color(srgb) dark host text must be light',
      );

      const mixHost = document.createElement('div');
      mixHost.className = 'code-block';
      mixHost.style.background = 'color-mix(in srgb, rgb(245, 246, 248) 100%, rgb(245, 246, 248))';
      const mixPre = makeJsonlPre('mix-theme-1', 'run_shell', 77, 'echo mix');
      mixHost.appendChild(mixPre);
      document.body.appendChild(mixHost);

      assert(renderFunctionCall(mixPre, { current: false }) === true, 'color-mix card must render');
      const mixCard = document.querySelector<HTMLElement>('.function-block[data-block-id="mix-theme-1"]');
      assert(mixCard !== null && mixCard.classList.contains('theme-light'), `color-mix light host must be theme-light, got ${mixCard?.className}`);
      assert(
        brightnessOf(getComputedStyle(mixCard!.querySelector('.function-name-text')!).color) < 120,
        'color-mix light host text must be dark',
      );

      // Light color(srgb ...) local surface on a dark page must win over the dark body.
      setPageBackground('rgb(19, 19, 20)', 'rgb(232, 234, 237)');
      const lightHost = document.createElement('div');
      lightHost.className = 'code-block';
      lightHost.style.background = 'color(srgb 0.96 0.96 0.97)';
      const lightPre = makeJsonlPre('srgb-light-1', 'run_shell', 78, 'echo srgb light');
      lightHost.appendChild(lightPre);
      document.body.appendChild(lightHost);

      assert(renderFunctionCall(lightPre, { current: false }) === true, 'Light color(srgb) card must render');
      const lightCard = document.querySelector<HTMLElement>('.function-block[data-block-id="srgb-light-1"]');
      assert(lightCard !== null && lightCard.classList.contains('theme-light'), `Light color(srgb) host must be theme-light, got ${lightCard?.className}`);
      assert(
        brightnessOf(getComputedStyle(lightCard!.querySelector('.function-name-text')!).color) < 120,
        'Light color(srgb) host text must be dark',
      );
    } finally {
      resetPageBackground();
    }
  });

  // Test 29: Gemini Disable All blocks discovery meta-tools (both bare and prefixed) from auto-executing or sending empty replies
  await runTest('Gemini Disable All blocks bare and prefixed discovery meta-tools from auto-executing or auto-sending', async () => {
    window.__setMockPath('/app/gemini-disable-all');
    const page = mountGeminiDom();
    setupGeminiAdapter();
    useUIStore.setState(state => ({
      ...state,
      preferences: {
        ...state.preferences,
        autoExecute: false,
        autoDiscovery: true,
        autoInsert: true,
        autoSubmit: true,
        autoExecuteDelay: 0,
        autoInsertDelay: 0,
        autoSubmitDelay: 0,
      },
    }));
    useToolStore.setState(state => ({
      ...state,
      availableTools: [{ name: 'webcodex.list_projects', description: 'List projects', schema: '{}' }],
      enabledTools: new Set(), // Disable All
    }));
    initializeGeminiTurnGate();
    await automationService.initialize();

    let execCount = 0;
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async () => {
        execCount++;
        return 'No tools match "projects".';
      },
    };

    try {
      // Arm a live Gemini turn so turn-gate allows current-turn cards; Disable All must still block discovery.
      notifyGeminiSubmission();
      const response = document.createElement('model-response');
      const preBare = document.createElement('pre');
      preBare.setAttribute('data-block-id', 'gemini-disable-bare-1');
      preBare.textContent = [
        '{"type":"function_call_start","name":"tool_lookup","call_id":81}',
        '{"type":"parameter","key":"query","value":"projects"}',
        '{"type":"function_call_end","call_id":81}',
      ].join('\n');
      const prePrefixed = document.createElement('pre');
      prePrefixed.setAttribute('data-block-id', 'gemini-disable-prefixed-1');
      prePrefixed.textContent = [
        '{"type":"function_call_start","name":"webcodex.tool_lookup","call_id":82}',
        '{"type":"parameter","key":"query","value":"projects"}',
        '{"type":"function_call_end","call_id":82}',
      ].join('\n');
      response.append(preBare, prePrefixed);
      document.body.appendChild(response);

      assert(renderFunctionCall(preBare, { current: false }) === true, 'Bare tool_lookup card must render');
      assert(renderFunctionCall(prePrefixed, { current: false }) === true, 'Prefixed webcodex.tool_lookup card must render');

      await sleep(1100);
      assert(execCount === 0, `Disable All on Gemini must prevent discovery auto-execution, got ${execCount}`);
      assert(page.sentMessages.length === 0, `Disable All on Gemini must not auto-send discovery output, got ${page.sentMessages.length}`);
    } finally {
      delete (window as any).mcpClient;
      delete (window as any).__mcpAvailableToolNames;
    }
  });

  // Test 30: Steps 10 -> 10b -> 14 repeated webcodex.run_shell (project ~p1, call_id: 1) across turns
  await runTest('Gemini executes and auto-submits repeated identical tool calls with call_id=1 across turns (Steps 10 -> 10b -> 14)', async () => {
    window.__setMockPath('/app/fg-steps-10-10b-14');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    useToolStore.setState(state => ({
      ...state,
      availableTools: [{ name: 'webcodex.run_shell', description: 'Run shell', schema: '{}' }],
      enabledTools: new Set(['webcodex.run_shell']),
    }));
    initializeGeminiTurnGate();
    await automationService.initialize();

    const common = String.raw`$env:JAVA_HOME = (Resolve-Path 'bookreader\.tooling\jdk\jdk-17.0.20.1+1').Path; $env:PATH = "$env:JAVA_HOME\bin;$env:PATH"; Set-Location bookreader; .\gradlew.bat :androidApp:testDebugUnitTest`;
    const withCompile = [common, ':androidApp:compileDebugAndroidTestKotlin', '--console=plain'].join(' ');
    const unitOnly = `${common} --console=plain`;
    const markers = ['STEP10_MARKER_FAIL', 'STEP10B_MARKER_UNIT', 'STEP14_MARKER_PASS_NEW'];
    const execRounds: number[] = [];
    let currentRound = 0;

    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (_name: string, _args: any) => {
        execRounds.push(currentRound);
        return markers[execRounds.length - 1] ?? `UNEXPECTED_${execRounds.length}`;
      },
    };

    const appendModelToolCard = (blockId: string, description: string, command: string) => {
      const response = document.createElement('model-response');
      const pre = document.createElement('pre');
      pre.setAttribute('data-block-id', blockId);
      pre.textContent = [
        JSON.stringify({ type: 'function_call_start', name: 'webcodex.run_shell', call_id: 1 }),
        JSON.stringify({ type: 'description', text: description }),
        JSON.stringify({ type: 'parameter', key: 'project', value: '~p1' }),
        JSON.stringify({ type: 'parameter', key: 'command', value: command }),
        JSON.stringify({ type: 'function_call_end', call_id: 1 }),
      ].join('\n');
      response.appendChild(pre);
      document.body.appendChild(response);
      return { response, pre };
    };

    const appendSentUserResultTurn = (sentText: string) => {
      const uq = document.createElement('user-query');
      const qc = document.createElement('div');
      qc.className = 'query-content';
      qc.textContent = sentText;
      uq.appendChild(qc);
      document.body.appendChild(uq);
      renderFunctionResult(qc, { current: false });
    };

    // Round 1 (Step 10): user submits via Enter
    currentRound = 1;
    page.editor.textContent = 'Run Step 10';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));
    appendSentUserResultTurn('Run Step 10');

    const round1 = appendModelToolCard('step-10-card', '使用内置 JDK 17 运行 androidApp 宿主单测并编译 DebugAndroidTest', withCompile);
    assert(renderFunctionCall(round1.pre, { current: false }) === true, 'Step 10 card must render');

    const waitRound1 = Date.now() + 4000;
    while (Date.now() < waitRound1 && page.sentMessages.length < 1) await sleep(50);
    assert(page.sentMessages.length === 1, `Step 10 must auto-submit once, got ${page.sentMessages.length}`);
    assert(page.sentMessages[0].includes('STEP10_MARKER_FAIL'), `Step 10 submit missing marker: ${page.sentMessages[0]}`);
    appendSentUserResultTurn(page.sentMessages[0]);

    // Round 2 (Step 10b): triggered directly by Round 1 auto-submit
    currentRound = 2;
    const round2 = appendModelToolCard('step-10b-card', '执行 androidApp 宿主单测（利用已有缓存加速）', unitOnly);
    assert(renderFunctionCall(round2.pre, { current: false }) === true, 'Step 10b card must render');

    const waitRound2 = Date.now() + 4000;
    while (Date.now() < waitRound2 && page.sentMessages.length < 2) await sleep(50);
    assert(page.sentMessages.length === 2, `Step 10b must auto-submit once, got ${page.sentMessages.length}`);
    assert(page.sentMessages[1].includes('STEP10B_MARKER_UNIT'), `Step 10b submit missing marker: ${page.sentMessages[1]}`);
    appendSentUserResultTurn(page.sentMessages[1]);

    // Confirm Step 10 history remains in localStorage before Step 14
    const withCompileSig = generateContentSignature('webcodex.run_shell', { project: '~p1', command: withCompile });
    assert(
      getPreviousExecution('webcodex.run_shell', '1', withCompileSig) !== null,
      'localStorage history from Step 10 must be preserved before Step 14',
    );

    // Round 3 (Step 14): identical command + project + call_id=1 as Step 10, triggered by Round 2 auto-submit
    currentRound = 3;
    const round3 = appendModelToolCard('step-14-card', '运行 androidApp 宿主单测并编译 DebugAndroidTest', withCompile);
    assert(renderFunctionCall(round3.pre, { current: false }) === true, 'Step 14 card must render');

    const waitRound3 = Date.now() + 4000;
    while (Date.now() < waitRound3 && page.sentMessages.length < 3) await sleep(50);
    await sleep(200);

    const perRoundCounts = [1, 2, 3].map(r => execRounds.filter(x => x === r).length);
    assert(
      perRoundCounts.join(',') === '1,1,1',
      `Expected per-round auto-executions 1,1,1, got ${perRoundCounts.join(',')} (total=${execRounds.length})`,
    );
    assert(page.sentMessages.length === 3, `Expected 3 auto-submits across rounds, got ${page.sentMessages.length}`);
    assert(
      page.sentMessages[2].includes('STEP14_MARKER_PASS_NEW') && !page.sentMessages[2].includes('STEP10_MARKER_FAIL'),
      `Step 14 must send new marker without old marker: ${page.sentMessages[2]}`,
    );
    const step14Card = round3.response.querySelector('.function-block');
    assert(
      step14Card?.querySelector('.function-history-panel') !== null &&
        step14Card?.querySelector('.function-reexecute-button') !== null,
      'Step 14 card must preserve Last run / Run again history panel',
    );
    void adapter;
  });

  // Test 31: Same-turn duplicate render/remount deduplication + two distinct call_ids in one reply (single & multi-card)
  await runTest('Gemini dedupes duplicate render/remount within same turn while running two distinct call_ids in one reply', async () => {
    window.__setMockPath('/app/fg-dedupe-and-multi');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    useToolStore.setState(state => ({
      ...state,
      availableTools: [{ name: 'webcodex.run_shell', description: 'Run shell', schema: '{}' }],
      enabledTools: new Set(['webcodex.run_shell']),
    }));
    useUIStore.setState(state => ({
      ...state,
      preferences: {
        ...state.preferences,
        autoExecute: true,
        autoInsert: true,
        autoSubmit: true,
        autoExecuteDelay: 0.4,
        autoInsertDelay: 0,
        autoSubmitDelay: 0,
      },
    }));
    initializeGeminiTurnGate();
    await automationService.initialize();

    const dispatchedCalls: string[] = [];
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (_name: string, args: any) => {
        const marker = `${args?.command ?? ''}`;
        dispatchedCalls.push(marker);
        return `out:${marker}`;
      },
    };

    // Part 1: Duplicate render + remount inside same <model-response> -> executes once & submits once
    page.editor.textContent = 'Run once in turn 1';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));

    const resp1 = document.createElement('model-response');
    const preA = document.createElement('pre');
    preA.setAttribute('data-block-id', 'dup-a');
    preA.textContent = [
      JSON.stringify({ type: 'function_call_start', name: 'webcodex.run_shell', call_id: 1 }),
      JSON.stringify({ type: 'parameter', key: 'project', value: '~p1' }),
      JSON.stringify({ type: 'parameter', key: 'command', value: 'echo same-cmd' }),
      JSON.stringify({ type: 'function_call_end', call_id: 1 }),
    ].join('\n');
    resp1.appendChild(preA);
    document.body.appendChild(resp1);

    assert(renderFunctionCall(preA, { current: false }) === true, 'dup-a must render');
    renderFunctionCall(preA, { current: false });

    await sleep(100);
    resp1.querySelector('.function-block[data-block-id="dup-a"]')?.remove();
    preA.remove();
    const preB = document.createElement('pre');
    preB.setAttribute('data-block-id', 'dup-b');
    preB.textContent = preA.textContent;
    resp1.appendChild(preB);
    renderFunctionCall(preB, { current: false });

    const waitPart1 = Date.now() + 4000;
    while (Date.now() < waitPart1 && page.sentMessages.length < 1) await sleep(50);
    assert(page.sentMessages.length === 1, `Part 1 must auto-submit once, got ${page.sentMessages.length}`);
    assert(dispatchedCalls.length === 1, `Part 1 must execute once despite remount, got ${dispatchedCalls.length}`);

    // Remount a 3rd card with the same call_id inside the completed resp1 -> still 1 execution total
    const preC = document.createElement('pre');
    preC.setAttribute('data-block-id', 'dup-c');
    preC.textContent = preA.textContent;
    resp1.appendChild(preC);
    renderFunctionCall(preC, { current: false });
    await sleep(1100);
    assert(dispatchedCalls.length === 1, `Remounting call_id=1 in completed response must stay at 1 execution, got ${dispatchedCalls.length}`);
    assert(page.sentMessages.length === 1, `Remounting must not trigger extra submit, got ${page.sentMessages.length}`);

    // Part 2: New turn with multi-call JSONL (renderCard) containing call_id=1 (reusing echo same-cmd) and call_id=2
    const uq1 = document.createElement('user-query');
    uq1.textContent = page.sentMessages[0];
    document.body.appendChild(uq1);

    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoExecuteDelay: 0 },
    }));
    await automationService.updateAutomationStateOnWindow();

    const resp2 = document.createElement('model-response');
    const preMulti = document.createElement('pre');
    preMulti.setAttribute('data-block-id', 'multi-same-turn');
    preMulti.textContent = [
      JSON.stringify({ type: 'function_call_start', name: 'webcodex.run_shell', call_id: 1 }),
      JSON.stringify({ type: 'parameter', key: 'project', value: '~p1' }),
      JSON.stringify({ type: 'parameter', key: 'command', value: 'echo same-cmd' }),
      JSON.stringify({ type: 'function_call_end', call_id: 1 }),
      JSON.stringify({ type: 'function_call_start', name: 'webcodex.run_shell', call_id: 2 }),
      JSON.stringify({ type: 'parameter', key: 'project', value: '~p1' }),
      JSON.stringify({ type: 'parameter', key: 'command', value: 'echo second-call' }),
      JSON.stringify({ type: 'function_call_end', call_id: 2 }),
    ].join('\n');
    resp2.appendChild(preMulti);
    document.body.appendChild(resp2);

    assert(renderFunctionCall(preMulti, { current: false }) === true, 'Multi-call block must render');

    const waitPart2 = Date.now() + 5000;
    while (Date.now() < waitPart2 && page.sentMessages.length < 2) await sleep(50);
    await sleep(200);
    assert(dispatchedCalls.length === 3, `Expected 1 + 2 = 3 total executions, got ${dispatchedCalls.length}`);
    assert(page.sentMessages.length === 2, `Expected 2 total submits (1 coalesced for multi-call), got ${page.sentMessages.length}`);
    assert(
      page.sentMessages[1].includes('out:echo same-cmd') && page.sentMessages[1].includes('out:echo second-call'),
      `Coalesced reply must contain both outputs: ${page.sentMessages[1]}`,
    );
    void adapter;
  });

  // Test 32: Switching conversation during autoExecuteDelay never clicks a same-name/same-call_id card in target chat
  await runTest('Gemini conversation switch during autoExecuteDelay cancels old timer instead of clicking new chat card', async () => {
    window.__setMockPath('/app/chat-switch-a');
    mountGeminiDom();
    setupGeminiAdapter();
    useToolStore.setState(state => ({
      ...state,
      availableTools: [{ name: 'webcodex.run_shell', description: 'Run shell', schema: '{}' }],
      enabledTools: new Set(['webcodex.run_shell']),
    }));
    useUIStore.setState(state => ({
      ...state,
      preferences: {
        ...state.preferences,
        autoExecute: true,
        autoInsert: true,
        autoSubmit: true,
        autoExecuteDelay: 0.7,
        autoInsertDelay: 0,
        autoSubmitDelay: 0,
      },
    }));
    initializeGeminiTurnGate();
    await automationService.initialize();

    let execCount = 0;
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async () => {
        execCount++;
        return 'should-not-run';
      },
    };

    notifyGeminiSubmission();
    const respA = document.createElement('model-response');
    const preA = document.createElement('pre');
    preA.setAttribute('data-block-id', 'switch-shared-id');
    preA.textContent = [
      JSON.stringify({ type: 'function_call_start', name: 'webcodex.run_shell', call_id: 1 }),
      JSON.stringify({ type: 'parameter', key: 'project', value: '~p1' }),
      JSON.stringify({ type: 'parameter', key: 'command', value: 'echo cmd' }),
      JSON.stringify({ type: 'function_call_end', call_id: 1 }),
    ].join('\n');
    respA.appendChild(preA);
    document.body.appendChild(respA);
    assert(renderFunctionCall(preA, { current: false }) === true, 'Chat A card must render');

    // Switch to Chat B during Chat A's 700ms+ autoExecuteDelay and render an identically named/id'd card
    await sleep(150);
    respA.remove();
    window.__setMockPath('/app/chat-switch-b');
    const respB = document.createElement('model-response');
    const preB = document.createElement('pre');
    preB.setAttribute('data-block-id', 'switch-shared-id');
    preB.textContent = preA.textContent;
    respB.appendChild(preB);
    document.body.appendChild(respB);
    renderFunctionCall(preB, { current: false });

    await sleep(1400);
    assert(execCount === 0, `Chat A timer must not execute Chat B card, got ${execCount}`);

    // Even if Chat C is armed manually (with autoExecute OFF), an old timer from Chat B/A must not click Chat C's card
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoExecute: true, autoExecuteDelay: 0.7 },
    }));
    await automationService.updateAutomationStateOnWindow();
    notifyGeminiSubmission();
    const preB2 = document.createElement('pre');
    preB2.setAttribute('data-block-id', 'switch-c-id');
    preB2.textContent = preA.textContent;
    respB.appendChild(preB2);
    assert(renderFunctionCall(preB2, { current: false }) === true, 'Chat B2 card must render');

    await sleep(150);
    respB.remove();
    window.__setMockPath('/app/chat-switch-c');
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoExecute: false, autoDiscovery: false },
    }));
    await automationService.updateAutomationStateOnWindow();
    notifyGeminiSubmission();
    const respC = document.createElement('model-response');
    const preC = document.createElement('pre');
    preC.setAttribute('data-block-id', 'switch-c-id');
    preC.textContent = preA.textContent;
    respC.appendChild(preC);
    document.body.appendChild(respC);
    renderFunctionCall(preC, { current: false });

    await sleep(1400);
    assert(execCount === 0, `Old timer must not click armed Chat C card when Chat C has autoExecute=false, got ${execCount}`);
  });

  // Test 33: Manual Run during autoExecuteDelay cancels pending auto-exec even across remount, while deliberate second manual Run works
  await runTest('Gemini manual Run during autoExecuteDelay cancels pending auto-exec across remount while allowing second manual Run', async () => {
    window.__setMockPath('/app/fg-manual-preempt');
    const page = mountGeminiDom();
    setupGeminiAdapter();
    useToolStore.setState(state => ({
      ...state,
      availableTools: [{ name: 'webcodex.run_shell', description: 'Run shell', schema: '{}' }],
      enabledTools: new Set(['webcodex.run_shell']),
    }));
    useUIStore.setState(state => ({
      ...state,
      preferences: {
        ...state.preferences,
        autoExecute: true,
        autoInsert: true,
        autoSubmit: true,
        autoExecuteDelay: 0.8,
        autoInsertDelay: 0,
        autoSubmitDelay: 0,
      },
    }));
    initializeGeminiTurnGate();
    await automationService.initialize();

    let execCount = 0;
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async () => {
        execCount++;
        return `manual-res-${execCount}`;
      },
    };

    page.editor.textContent = 'Run manually first';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));

    const resp = document.createElement('model-response');
    const pre1 = document.createElement('pre');
    pre1.setAttribute('data-block-id', 'manual-preempt-1');
    pre1.textContent = [
      JSON.stringify({ type: 'function_call_start', name: 'webcodex.run_shell', call_id: 1 }),
      JSON.stringify({ type: 'parameter', key: 'project', value: '~p1' }),
      JSON.stringify({ type: 'parameter', key: 'command', value: 'echo manual' }),
      JSON.stringify({ type: 'function_call_end', call_id: 1 }),
    ].join('\n');
    resp.appendChild(pre1);
    document.body.appendChild(resp);
    assert(renderFunctionCall(pre1, { current: false }) === true, 'Initial card must render');

    // Manual Run at ~150ms during 800ms autoExecuteDelay
    await sleep(150);
    const btn1 = resp.querySelector<HTMLButtonElement>('.function-block[data-block-id="manual-preempt-1"] .execute-button');
    assert(btn1 !== null, 'Run button must exist');
    btn1!.click();

    // Wait briefly so manual call resolves, then verify remounting a replacement card before timer would have elapsed does NOT auto-execute
    await sleep(50);
    resp.querySelector('.function-block[data-block-id="manual-preempt-1"]')?.remove();
    pre1.remove();
    const pre2 = document.createElement('pre');
    pre2.setAttribute('data-block-id', 'manual-preempt-2');
    pre2.textContent = pre1.textContent;
    resp.appendChild(pre2);
    renderFunctionCall(pre2, { current: false });

    const waitSend1 = Date.now() + 3000;
    while (Date.now() < waitSend1 && page.sentMessages.length < 1) await sleep(50);
    await sleep(1400);
    assert(execCount === 1, `Pending auto-exec and remount must stay cancelled after manual Run, got ${execCount}`);
    assert(page.sentMessages.length === 1, `Expected 1 submit from manual Run, got ${page.sentMessages.length}`);

    // Deliberate second manual click on remounted card still works
    const btn2 = resp.querySelector<HTMLButtonElement>('.function-block[data-block-id="manual-preempt-2"] .execute-button');
    assert(btn2 !== null, 'Remounted card Run button must exist');
    btn2!.click();
    await sleep(80);
    assert(execCount === 2, `Second deliberate manual Run must execute, got ${execCount}`);
  });

  // Test 34 (P1): Remounting previous complete model-response before new user-query mounts must not steal next turn's call_id=1
  await runTest('Gemini ignores remounted previous reply before new user-query and still runs next turn call_id=1', async () => {
    window.__setMockPath('/app/fg-p1-remount-steal');
    const page = mountGeminiDom();
    setupGeminiAdapter();
    useToolStore.setState(state => ({
      ...state,
      availableTools: [{ name: 'webcodex.run_shell', description: 'Run shell', schema: '{}' }],
      enabledTools: new Set(['webcodex.run_shell']),
    }));
    initializeGeminiTurnGate();
    await automationService.initialize();

    const markers = ['OLD_MARKER', 'NEW_MARKER', 'THIRD_MARKER'];
    const executedCommands: string[] = [];
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (_name: string, args: any) => {
        executedCommands.push(String(args?.command ?? ''));
        return markers[executedCommands.length - 1] ?? `EXTRA_${executedCommands.length}`;
      },
    };

    const makeCallPre = (blockId: string, command: string) => {
      const pre = document.createElement('pre');
      pre.setAttribute('data-block-id', blockId);
      pre.textContent = [
        JSON.stringify({ type: 'function_call_start', name: 'webcodex.run_shell', call_id: 1 }),
        JSON.stringify({ type: 'parameter', key: 'project', value: '~p1' }),
        JSON.stringify({ type: 'parameter', key: 'command', value: command }),
        JSON.stringify({ type: 'function_call_end', call_id: 1 }),
      ].join('\n');
      return pre;
    };

    // Round 1
    page.editor.textContent = 'Run old command';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));
    const uq1 = document.createElement('user-query');
    uq1.textContent = 'Run old command';
    const mr1 = document.createElement('model-response');
    const pre1 = makeCallPre('p1-r1', 'cmd-old');
    mr1.appendChild(pre1);
    document.body.append(uq1, mr1);
    assert(renderFunctionCall(pre1, { current: false }) === true, 'Round 1 card must render');

    const waitR1 = Date.now() + 4000;
    while (Date.now() < waitR1 && page.sentMessages.length < 1) await sleep(50);
    assert(page.sentMessages.length === 1 && page.sentMessages[0].includes('OLD_MARKER'), 'Round 1 must execute and send OLD_MARKER once');
    assert(executedCommands.length === 1, `Expected 1 execution after Round 1, got ${executedCommands.length}`);

    // Gemini remounts previous complete mr1 BEFORE uq2 appears (immediately after Round 1 auto-submit armed Round 2)
    mr1.remove();
    const mr1Remount = document.createElement('model-response');
    const pre1Remount = makeCallPre('p1-r1-remount', 'cmd-old');
    mr1Remount.appendChild(pre1Remount);
    document.body.appendChild(mr1Remount);
    assert(renderFunctionCall(pre1Remount, { current: false }) === true, 'Remounted card may render visually');

    await sleep(1200);
    assert(
      executedCommands.length === 1 && page.sentMessages.length === 1,
      `Remounted previous reply must NOT re-execute or steal Round 2, got execs=${executedCommands.length}, sends=${page.sentMessages.length}`,
    );

    // Mount Round 2 user-query (folded tool result) + new model-response reusing call_id=1
    const uq2 = document.createElement('user-query');
    const qc2 = document.createElement('div');
    qc2.className = 'query-content';
    qc2.textContent = page.sentMessages[0];
    uq2.appendChild(qc2);
    document.body.appendChild(uq2);
    renderFunctionResult(qc2, { current: false });

    const mr2 = document.createElement('model-response');
    const pre2 = makeCallPre('p1-r2', 'cmd-new');
    mr2.appendChild(pre2);
    document.body.appendChild(mr2);
    assert(renderFunctionCall(pre2, { current: false }) === true, 'Round 2 card must render');

    const waitR2 = Date.now() + 4000;
    while (Date.now() < waitR2 && page.sentMessages.length < 2) await sleep(50);
    assert(
      executedCommands.length === 2 && executedCommands[1] === 'cmd-new',
      `Round 2 new command must execute once, got ${JSON.stringify(executedCommands)}`,
    );
    assert(
      page.sentMessages.length === 2 && page.sentMessages[1].includes('NEW_MARKER'),
      `Round 2 must auto-submit NEW_MARKER once, got ${JSON.stringify(page.sentMessages)}`,
    );

    // Full-turn DOM replacement (both uq2 and mr2 replaced before uq3 mounts) must also be ignored
    uq2.remove();
    mr2.remove();
    const uq2Fresh = document.createElement('user-query');
    uq2Fresh.innerHTML = uq2.innerHTML;
    const mr2Remount = document.createElement('model-response');
    const pre2Remount = makeCallPre('p1-r2-remount', 'cmd-new');
    mr2Remount.appendChild(pre2Remount);
    document.body.append(uq2Fresh, mr2Remount);
    assert(renderFunctionCall(pre2Remount, { current: false }) === true, 'Full-turn remount card may render visually');

    await sleep(1200);
    assert(
      executedCommands.length === 2 && page.sentMessages.length === 2,
      `Full-turn DOM replacement before uq3 must not re-execute or steal Round 3, got execs=${executedCommands.length}, sends=${page.sentMessages.length}`,
    );

    // Mount Round 3 uq3 + mr3 with call_id=1 -> executes cleanly and sends THIRD_MARKER
    const uq3 = document.createElement('user-query');
    const qc3 = document.createElement('div');
    qc3.className = 'query-content';
    qc3.textContent = page.sentMessages[1];
    uq3.appendChild(qc3);
    document.body.appendChild(uq3);
    renderFunctionResult(qc3, { current: false });

    const mr3 = document.createElement('model-response');
    const pre3 = makeCallPre('p1-r3', 'cmd-third');
    mr3.appendChild(pre3);
    document.body.appendChild(mr3);
    assert(renderFunctionCall(pre3, { current: false }) === true, 'Round 3 card must render');

    const waitR3 = Date.now() + 4000;
    while (Date.now() < waitR3 && page.sentMessages.length < 3) await sleep(50);
    assert(
      executedCommands.length === 3 && executedCommands[2] === 'cmd-third',
      `Round 3 must execute cmd-third, got ${JSON.stringify(executedCommands)}`,
    );
    assert(
      page.sentMessages.length === 3 && page.sentMessages[2].includes('THIRD_MARKER'),
      `Round 3 must submit THIRD_MARKER, got ${JSON.stringify(page.sentMessages)}`,
    );
  });

  // Test 35 (P2): Regenerating a Gemini response gives the regenerated reply a fresh turn identity even when reusing call_id=1
  await runTest('Gemini regenerated response gets fresh turn identity across new element, in-place, and explicit Redo click with call_id=1', async () => {
    window.__setMockPath('/app/fg-p2-regenerate');
    const page = mountGeminiDom();
    setupGeminiAdapter();
    useToolStore.setState(state => ({
      ...state,
      availableTools: [{ name: 'webcodex.run_shell', description: 'Run shell', schema: '{}' }],
      enabledTools: new Set(['webcodex.run_shell']),
    }));
    useUIStore.setState(state => ({
      ...state,
      preferences: {
        ...state.preferences,
        autoExecute: true,
        autoInsert: false,
        autoSubmit: false,
        autoExecuteDelay: 0,
      },
    }));
    initializeGeminiTurnGate();
    await automationService.initialize();

    const executedCommands: string[] = [];
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (_name: string, args: any) => {
        executedCommands.push(String(args?.command ?? ''));
        return `ok:${args?.command ?? ''}`;
      },
    };

    const makeCallText = (command: string, complete: boolean) => {
      const lines = [
        JSON.stringify({ type: 'function_call_start', name: 'webcodex.run_shell', call_id: 1 }),
        JSON.stringify({ type: 'parameter', key: 'project', value: '~p1' }),
        JSON.stringify({ type: 'parameter', key: 'command', value: command }),
      ];
      if (complete) lines.push(JSON.stringify({ type: 'function_call_end', call_id: 1 }));
      return lines.join('\n');
    };

    // Initial turn: cmd-v1 with call_id=1
    page.editor.textContent = 'Run initial command';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));
    const uq1 = document.createElement('user-query');
    uq1.textContent = 'Run initial command';
    const mr1 = document.createElement('model-response');
    const pre1 = document.createElement('pre');
    pre1.setAttribute('data-block-id', 'p2-v1');
    pre1.textContent = makeCallText('cmd-v1', true);
    mr1.appendChild(pre1);
    document.body.append(uq1, mr1);
    assert(renderFunctionCall(pre1, { current: false }) === true, 'v1 card must render');

    const wait1 = Date.now() + 3000;
    while (Date.now() < wait1 && executedCommands.length < 1) await sleep(50);
    assert(executedCommands.length === 1 && executedCommands[0] === 'cmd-v1', `Expected cmd-v1 execution, got ${JSON.stringify(executedCommands)}`);

    // Variant A: Regenerate replaces mr1 with a new <model-response> streaming cmd-v2 (Stop visible, no button click)
    page.setStop(true);
    mr1.remove();
    const mrRegenA = document.createElement('model-response');
    const pre2 = document.createElement('pre');
    pre2.setAttribute('data-block-id', 'p2-v2');
    pre2.textContent = makeCallText('cmd-v2', false);
    mrRegenA.appendChild(pre2);
    document.body.appendChild(mrRegenA);
    assert(renderFunctionCall(pre2, { current: false }) === true, 'v2 streaming card must render');
    pre2.textContent = makeCallText('cmd-v2', true);
    page.setStop(false);
    assert(renderFunctionCall(pre2, { current: false }) === true, 'v2 complete card must render');

    const wait2 = Date.now() + 3000;
    while (Date.now() < wait2 && executedCommands.length < 2) await sleep(50);
    assert(
      executedCommands.length === 2 && executedCommands[1] === 'cmd-v2',
      `Variant A regenerate must execute cmd-v2 with call_id=1, got ${JSON.stringify(executedCommands)}`,
    );

    // Variant B: In-place regenerate inside the same mrRegenA (removing old card/pre and streaming cmd-v3, Stop visible)
    page.setStop(true);
    mrRegenA.querySelector('.function-block[data-block-id="p2-v2"]')?.remove();
    pre2.remove();
    const pre3 = document.createElement('pre');
    pre3.setAttribute('data-block-id', 'p2-v3');
    pre3.textContent = makeCallText('cmd-v3', false);
    mrRegenA.appendChild(pre3);
    assert(renderFunctionCall(pre3, { current: false }) === true, 'v3 streaming card must render');
    pre3.textContent = makeCallText('cmd-v3', true);
    page.setStop(false);
    assert(renderFunctionCall(pre3, { current: false }) === true, 'v3 complete card must render');

    const wait3 = Date.now() + 3000;
    while (Date.now() < wait3 && executedCommands.length < 3) await sleep(50);
    assert(
      executedCommands.length === 3 && executedCommands[2] === 'cmd-v3',
      `Variant B in-place regenerate must execute cmd-v3 with call_id=1, got ${JSON.stringify(executedCommands)}`,
    );

    // Variant C: Explicit Redo button click followed by already-complete mrRegenC (cmd-v4, call_id=1),
    // and confirm a subsequent non-regen complete remount of mrRegenC does NOT run again.
    const redoBtn = document.createElement('button');
    redoBtn.type = 'button';
    redoBtn.setAttribute('aria-label', 'Redo');
    redoBtn.textContent = 'Redo';
    mrRegenA.appendChild(redoBtn);
    redoBtn.click();

    mrRegenA.remove();
    const mrRegenC = document.createElement('model-response');
    const pre4 = document.createElement('pre');
    pre4.setAttribute('data-block-id', 'p2-v4');
    pre4.textContent = makeCallText('cmd-v4', true);
    mrRegenC.appendChild(pre4);
    document.body.appendChild(mrRegenC);
    assert(renderFunctionCall(pre4, { current: false }) === true, 'v4 complete card after Redo click must render');

    const wait4 = Date.now() + 3000;
    while (Date.now() < wait4 && executedCommands.length < 4) await sleep(50);
    assert(
      executedCommands.length === 4 && executedCommands[3] === 'cmd-v4',
      `Variant C explicit Redo click must execute cmd-v4 with call_id=1, got ${JSON.stringify(executedCommands)}`,
    );

    mrRegenC.remove();
    const mrRegenCRemount = document.createElement('model-response');
    const pre4Remount = document.createElement('pre');
    pre4Remount.setAttribute('data-block-id', 'p2-v4-remount');
    pre4Remount.textContent = makeCallText('cmd-v4', true);
    mrRegenCRemount.appendChild(pre4Remount);
    document.body.appendChild(mrRegenCRemount);
    renderFunctionCall(pre4Remount, { current: false });
    await sleep(1100);
    assert(
      executedCommands.length === 4,
      `Subsequent complete remount after Variant C must stay at 4 executions, got ${executedCommands.length}`,
    );
  });

  // Test 36 (Review P1 via direct DOM observer): Same-reply partial->complete redraw without Stop or Redo must NOT re-execute
  await runTest('Gemini direct observer does not re-execute same-reply partial-to-complete redraw when Stop/Redo are absent', async () => {
    window.__setMockPath('/app/fg-observer-redraw-p1');
    const page = mountGeminiDom();
    setupGeminiAdapter();
    useToolStore.setState(state => ({
      ...state,
      availableTools: [{ name: 'webcodex.run_shell', description: 'Run shell', schema: '{}' }],
      enabledTools: new Set(['webcodex.run_shell']),
    }));
    initializeGeminiTurnGate();
    await automationService.initialize();
    startDirectMonitoring();

    const calls: string[] = [];
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (_name: string, args: any) => {
        const marker = String(args?.command ?? '');
        calls.push(marker);
        return `res:${marker}`;
      },
    };

    const makeCallText = (command: string, complete: boolean) => {
      const lines = [
        JSON.stringify({ type: 'function_call_start', name: 'webcodex.run_shell', call_id: 1 }),
        JSON.stringify({ type: 'parameter', key: 'project', value: '~p1' }),
        JSON.stringify({ type: 'parameter', key: 'command', value: command }),
      ];
      if (complete) lines.push(JSON.stringify({ type: 'function_call_end', call_id: 1 }));
      return lines.join('\n');
    };

    page.editor.textContent = 'Run once and redraw';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));

    const uq1 = document.createElement('user-query');
    uq1.textContent = 'Run once and redraw';
    const mr1 = document.createElement('model-response');
    mr1.id = 'resp-1';
    const pre1 = document.createElement('pre');
    pre1.textContent = makeCallText('first-marker', true);
    mr1.appendChild(pre1);
    document.body.append(uq1, mr1);

    const waitExec1 = Date.now() + 3000;
    while (Date.now() < waitExec1 && calls.length < 1) await sleep(30);
    assert(calls.length === 1 && calls[0] === 'first-marker', `Expected 1 initial execution, got ${JSON.stringify(calls)}`);

    // Before auto-submit fires, redraw inside same mr1 (partial -> complete) with NO Stop and NO Redo
    mr1.querySelectorAll('.function-block, pre').forEach(el => el.remove());
    const preRedraw = document.createElement('pre');
    preRedraw.textContent = makeCallText('first-marker', false);
    mr1.appendChild(preRedraw);
    await sleep(60);
    preRedraw.textContent = makeCallText('first-marker', true);

    const waitSend = Date.now() + 4000;
    while (Date.now() < waitSend && page.sentMessages.length < 1) await sleep(50);
    await sleep(1200);

    const resultBlocks = (page.sentMessages[0]?.match(/<function_result\b/g) || []).length;
    assert(
      calls.length === 1 && calls[0] === 'first-marker',
      `Same-reply partial->complete redraw must NOT re-execute, got calls=${JSON.stringify(calls)}`,
    );
    assert(
      page.sentMessages.length === 1 && resultBlocks === 1,
      `Expected 1 auto-submit with 1 result block, got sent=${page.sentMessages.length}, resultBlocks=${resultBlocks}`,
    );
  });

  // Test 37 (Review P2 via direct DOM observer): Explicit Redo click with in-place streaming update on same model-response executes new command
  await runTest('Gemini direct observer executes in-place streaming update inside same model-response after explicit Redo click', async () => {
    window.__setMockPath('/app/fg-observer-redo-inplace-p2');
    const page = mountGeminiDom();
    setupGeminiAdapter();
    useToolStore.setState(state => ({
      ...state,
      availableTools: [{ name: 'webcodex.run_shell', description: 'Run shell', schema: '{}' }],
      enabledTools: new Set(['webcodex.run_shell']),
    }));
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoExecute: true, autoInsert: false, autoSubmit: false, autoExecuteDelay: 0 },
    }));
    initializeGeminiTurnGate();
    await automationService.initialize();
    startDirectMonitoring();

    const calls: string[] = [];
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (_name: string, args: any) => {
        const marker = String(args?.command ?? '');
        calls.push(marker);
        return `ok:${marker}`;
      },
    };

    const makeCallText = (command: string, complete: boolean) => {
      const lines = [
        JSON.stringify({ type: 'function_call_start', name: 'webcodex.run_shell', call_id: 1 }),
        JSON.stringify({ type: 'parameter', key: 'project', value: '~p1' }),
        JSON.stringify({ type: 'parameter', key: 'command', value: command }),
      ];
      if (complete) lines.push(JSON.stringify({ type: 'function_call_end', call_id: 1 }));
      return lines.join('\n');
    };

    page.editor.textContent = 'Run initial';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));

    const uq1 = document.createElement('user-query');
    uq1.textContent = 'Run initial';
    const mr1 = document.createElement('model-response');
    mr1.id = 'resp-1';
    const pre1 = document.createElement('pre');
    pre1.textContent = makeCallText('first-marker', true);
    mr1.appendChild(pre1);
    document.body.append(uq1, mr1);

    const wait1 = Date.now() + 3000;
    while (Date.now() < wait1 && calls.length < 1) await sleep(30);
    assert(calls.length === 1 && calls[0] === 'first-marker', `Expected first-marker execution, got ${JSON.stringify(calls)}`);

    // Explicit Redo click, keeping the same mr1 node in DOM and streaming a different command in place
    const redoBtn = document.createElement('button');
    redoBtn.type = 'button';
    redoBtn.setAttribute('aria-label', 'Redo');
    redoBtn.textContent = 'Redo';
    mr1.appendChild(redoBtn);
    redoBtn.click();

    mr1.querySelectorAll('.function-block, pre').forEach(el => el.remove());
    const pre2 = document.createElement('pre');
    pre2.textContent = makeCallText('second-marker', false);
    mr1.appendChild(pre2);
    await sleep(60);
    pre2.textContent = makeCallText('second-marker', true);

    const wait2 = Date.now() + 3000;
    while (Date.now() < wait2 && calls.length < 2) await sleep(50);
    assert(
      calls.length === 2 && calls[1] === 'second-marker',
      `In-place regenerate after explicit Redo must execute second-marker, got ${JSON.stringify(calls)}`,
    );
  });

  // Test 38 (Review P2 via direct DOM observer): New response with independent ID mounting BEFORE its user-query executes
  await runTest('Gemini direct observer executes newly identified model-response even when mounted before its user-query', async () => {
    window.__setMockPath('/app/fg-observer-early-reply-p2');
    const page = mountGeminiDom();
    setupGeminiAdapter();
    useToolStore.setState(state => ({
      ...state,
      availableTools: [{ name: 'webcodex.run_shell', description: 'Run shell', schema: '{}' }],
      enabledTools: new Set(['webcodex.run_shell']),
    }));
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoExecute: true, autoInsert: false, autoSubmit: false, autoExecuteDelay: 0 },
    }));
    initializeGeminiTurnGate();
    await automationService.initialize();
    startDirectMonitoring();

    const calls: string[] = [];
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (_name: string, args: any) => {
        const marker = String(args?.command ?? '');
        calls.push(marker);
        return `ok:${marker}`;
      },
    };

    const makeCallText = (command: string) =>
      [
        JSON.stringify({ type: 'function_call_start', name: 'webcodex.run_shell', call_id: 1 }),
        JSON.stringify({ type: 'parameter', key: 'project', value: '~p1' }),
        JSON.stringify({ type: 'parameter', key: 'command', value: command }),
        JSON.stringify({ type: 'function_call_end', call_id: 1 }),
      ].join('\n');

    // Round 1
    page.editor.textContent = 'First turn prompt';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));

    const uq1 = document.createElement('user-query');
    uq1.textContent = 'First turn prompt';
    const mr1 = document.createElement('model-response');
    mr1.id = 'resp-1';
    const pre1 = document.createElement('pre');
    pre1.textContent = makeCallText('first-marker');
    mr1.appendChild(pre1);
    document.body.append(uq1, mr1);

    const wait1 = Date.now() + 3000;
    while (Date.now() < wait1 && calls.length < 1) await sleep(30);
    assert(calls.length === 1 && calls[0] === 'first-marker', `Expected first-marker, got ${JSON.stringify(calls)}`);

    // Round 2: submit via Enter, mount new resp-2 BEFORE uq2 arrives, then mount uq2 between mr1 and mr2
    page.editor.textContent = 'Second turn prompt';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));

    const mr2 = document.createElement('model-response');
    mr2.id = 'resp-2';
    const pre2 = document.createElement('pre');
    pre2.textContent = makeCallText('second-marker');
    mr2.appendChild(pre2);
    document.body.appendChild(mr2);

    await sleep(100);
    const uq2 = document.createElement('user-query');
    uq2.textContent = 'Second turn prompt';
    document.body.insertBefore(uq2, mr2);

    const wait2 = Date.now() + 3000;
    while (Date.now() < wait2 && calls.length < 2) await sleep(50);
    assert(
      calls.length === 2 && calls[1] === 'second-marker',
      `New identified reply mounting before user-query must execute second-marker, got ${JSON.stringify(calls)}`,
    );
  });

  // Test 39 (Review P2 via direct DOM observer): Repeating identical prompt text when previous turn DOM is removed still executes new response with independent ID
  await runTest('Gemini direct observer executes second turn when prompt text repeats after prior turn nodes are removed', async () => {
    window.__setMockPath('/app/fg-observer-repeat-prompt-p2');
    const page = mountGeminiDom();
    setupGeminiAdapter();
    useToolStore.setState(state => ({
      ...state,
      availableTools: [{ name: 'webcodex.run_shell', description: 'Run shell', schema: '{}' }],
      enabledTools: new Set(['webcodex.run_shell']),
    }));
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoExecute: true, autoInsert: false, autoSubmit: false, autoExecuteDelay: 0 },
    }));
    initializeGeminiTurnGate();
    await automationService.initialize();
    startDirectMonitoring();

    const calls: string[] = [];
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (_name: string, args: any) => {
        const marker = String(args?.command ?? '');
        calls.push(marker);
        return `ok:${marker}`;
      },
    };

    const makeCallText = (command: string) =>
      [
        JSON.stringify({ type: 'function_call_start', name: 'webcodex.run_shell', call_id: 1 }),
        JSON.stringify({ type: 'parameter', key: 'project', value: '~p1' }),
        JSON.stringify({ type: 'parameter', key: 'command', value: command }),
        JSON.stringify({ type: 'function_call_end', call_id: 1 }),
      ].join('\n');

    // Round 1: "继续"
    page.editor.textContent = '继续';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));

    const uq1 = document.createElement('user-query');
    uq1.textContent = '继续';
    const mr1 = document.createElement('model-response');
    mr1.id = 'resp-1';
    const pre1 = document.createElement('pre');
    pre1.textContent = makeCallText('first-marker');
    mr1.appendChild(pre1);
    document.body.append(uq1, mr1);

    const wait1 = Date.now() + 3000;
    while (Date.now() < wait1 && calls.length < 1) await sleep(30);
    assert(calls.length === 1 && calls[0] === 'first-marker', `Expected first-marker, got ${JSON.stringify(calls)}`);

    // Round 2: identical "继续", prior turn DOM removed, new response has independent id="resp-2"
    page.editor.textContent = '继续';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));

    uq1.remove();
    mr1.remove();
    const uq2 = document.createElement('user-query');
    uq2.textContent = '继续';
    const mr2 = document.createElement('model-response');
    mr2.id = 'resp-2';
    const pre2 = document.createElement('pre');
    pre2.textContent = makeCallText('second-marker');
    mr2.appendChild(pre2);
    document.body.append(uq2, mr2);

    const wait2 = Date.now() + 3000;
    while (Date.now() < wait2 && calls.length < 2) await sleep(50);
    assert(
      calls.length === 2 && calls[1] === 'second-marker',
      `Repeated prompt text with independent resp-2 must execute second-marker, got ${JSON.stringify(calls)}`,
    );
  });

  // Test 40 (Review4 P1 — ongoing-redraw): Redrawing inside same reply while Stop stays visible must NOT re-execute or send 2 results
  await runTest('Gemini direct observer does not re-execute same-reply redraw while Stop stays continuously visible', async () => {
    window.__setMockPath('/app/fg-review4-ongoing-redraw');
    const page = mountGeminiDom();
    setupGeminiAdapter();
    useToolStore.setState(state => ({
      ...state,
      availableTools: [{ name: 'webcodex.run_shell', description: 'Run shell', schema: '{}' }],
      enabledTools: new Set(['webcodex.run_shell']),
    }));
    initializeGeminiTurnGate();
    await automationService.initialize();
    startDirectMonitoring();

    const calls: string[] = [];
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (_name: string, args: any) => {
        const marker = String(args?.command ?? '');
        calls.push(marker);
        return `res:${marker}`;
      },
    };

    const makeCallText = (command: string, complete: boolean) => {
      const lines = [
        JSON.stringify({ type: 'function_call_start', name: 'webcodex.run_shell', call_id: 1 }),
        JSON.stringify({ type: 'parameter', key: 'project', value: '~p1' }),
        JSON.stringify({ type: 'parameter', key: 'command', value: command }),
      ];
      if (complete) lines.push(JSON.stringify({ type: 'function_call_end', call_id: 1 }));
      return lines.join('\n');
    };

    page.editor.textContent = 'Ongoing Stop redraw';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));

    // Stop remains visible continuously throughout Turn 1 completion and subsequent redraw
    page.setStop(true);
    const uq1 = document.createElement('user-query');
    uq1.textContent = 'Ongoing Stop redraw';
    const mr1 = document.createElement('model-response');
    mr1.id = 'resp-ongoing-1';
    const pre1 = document.createElement('pre');
    pre1.textContent = makeCallText('first-marker', true);
    mr1.appendChild(pre1);
    document.body.append(uq1, mr1);

    const waitExec1 = Date.now() + 3000;
    while (Date.now() < waitExec1 && calls.length < 1) await sleep(30);
    assert(calls.length === 1 && calls[0] === 'first-marker', `Expected 1 initial execution, got ${JSON.stringify(calls)}`);

    // Stop is STILL visible; Gemini redraws card partial -> complete inside mr1
    mr1.querySelectorAll('.function-block, pre').forEach(el => el.remove());
    const preRedraw = document.createElement('pre');
    preRedraw.textContent = makeCallText('first-marker', false);
    mr1.appendChild(preRedraw);
    await sleep(60);
    preRedraw.textContent = makeCallText('first-marker', true);
    await sleep(800);

    // Generation finishes and Stop clears
    page.setStop(false);
    const waitSend = Date.now() + 4000;
    while (Date.now() < waitSend && page.sentMessages.length < 1) await sleep(50);
    await sleep(800);

    const resultBlocks = (page.sentMessages[0]?.match(/<function_result\b/g) || []).length;
    assert(
      calls.length === 1 && calls[0] === 'first-marker',
      `Ongoing-Stop redraw must NOT re-execute, got calls=${JSON.stringify(calls)}`,
    );
    assert(
      page.sentMessages.length === 1 && resultBlocks === 1,
      `Expected 1 auto-submit with 1 result block, got sent=${page.sentMessages.length}, resultBlocks=${resultBlocks}`,
    );
  });

  // Test 41 (Review4 P1 — late-history-id & history-stable-parent): Remounting old reply with late ID or inside stable parent wrapper must stay blocked while new turn runs
  await runTest('Gemini direct observer blocks remounted history gaining late ID or keeping outer wrapper ID while executing next turn', async () => {
    window.__setMockPath('/app/fg-review4-late-history-id');
    const page = mountGeminiDom();
    setupGeminiAdapter();
    useToolStore.setState(state => ({
      ...state,
      availableTools: [{ name: 'webcodex.run_shell', description: 'Run shell', schema: '{}' }],
      enabledTools: new Set(['webcodex.run_shell']),
    }));
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoExecute: true, autoInsert: false, autoSubmit: false, autoExecuteDelay: 0 },
    }));
    initializeGeminiTurnGate();
    await automationService.initialize();
    startDirectMonitoring();

    let calls: string[] = [];
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (_name: string, args: any) => {
        const marker = String(args?.command ?? '');
        calls.push(marker);
        return `ok:${marker}`;
      },
    };

    const makeCallText = (command: string) =>
      [
        JSON.stringify({ type: 'function_call_start', name: 'webcodex.run_shell', call_id: 1 }),
        JSON.stringify({ type: 'parameter', key: 'project', value: '~p1' }),
        JSON.stringify({ type: 'parameter', key: 'command', value: command }),
        JSON.stringify({ type: 'function_call_end', call_id: 1 }),
      ].join('\n');

    // Part A: late-history-id (Round 1 starts ID-less, remounts under uq1 with a newly assigned ID)
    page.editor.textContent = 'First turn prompt';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));

    const uq1 = document.createElement('user-query');
    uq1.textContent = 'First turn prompt';
    const mr1 = document.createElement('model-response');
    const pre1 = document.createElement('pre');
    pre1.textContent = makeCallText('first-marker');
    mr1.appendChild(pre1);
    document.body.append(uq1, mr1);

    const waitA1 = Date.now() + 3000;
    while (Date.now() < waitA1 && calls.length < 1) await sleep(30);
    assert(calls.length === 1 && calls[0] === 'first-marker', `Part A Round 1 failed: ${JSON.stringify(calls)}`);

    page.editor.textContent = 'Second turn prompt';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));

    mr1.remove();
    const mr1Late = document.createElement('model-response');
    mr1Late.id = 'resp-1-late';
    const pre1Late = document.createElement('pre');
    pre1Late.textContent = makeCallText('first-marker');
    mr1Late.appendChild(pre1Late);
    document.body.appendChild(mr1Late);

    await sleep(900);
    assert(calls.length === 1, `Part A late-ID history remount must stay blocked, got ${JSON.stringify(calls)}`);

    const uq2 = document.createElement('user-query');
    uq2.textContent = 'Second turn prompt';
    const mr2 = document.createElement('model-response');
    mr2.id = 'resp-2';
    const pre2 = document.createElement('pre');
    pre2.textContent = makeCallText('second-marker');
    mr2.appendChild(pre2);
    document.body.append(uq2, mr2);

    const waitA2 = Date.now() + 3000;
    while (Date.now() < waitA2 && calls.length < 2) await sleep(40);
    assert(calls.length === 2 && calls[1] === 'second-marker', `Part A new turn must run second-marker, got ${JSON.stringify(calls)}`);

    // Part B: history-stable-parent (outer <div id="turn-1"> without .conversation-container class)
    calls = [];
    document.querySelectorAll('#turn-1, #turn-2, user-query, model-response').forEach(el => el.remove());
    resetGeminiTurnGateForTests();
    performanceCleanup.clearAllCaches();
    window.__setMockPath('/app/fg-review4-stable-parent');

    page.editor.textContent = 'Stable parent turn 1';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));

    const turn1Wrap = document.createElement('div');
    turn1Wrap.id = 'turn-1';
    const uqB1 = document.createElement('user-query');
    uqB1.textContent = 'Stable parent turn 1';
    const mrB1 = document.createElement('model-response');
    const preB1 = document.createElement('pre');
    preB1.textContent = makeCallText('first-marker');
    mrB1.appendChild(preB1);
    turn1Wrap.append(uqB1, mrB1);
    document.body.appendChild(turn1Wrap);

    const waitB1 = Date.now() + 3000;
    while (Date.now() < waitB1 && calls.length < 1) await sleep(30);
    assert(calls.length === 1 && calls[0] === 'first-marker', `Part B Round 1 failed: ${JSON.stringify(calls)}`);

    page.editor.textContent = 'Stable parent turn 2';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));

    mrB1.remove();
    const mrB1Late = document.createElement('model-response');
    mrB1Late.id = 'resp-1-late';
    const preB1Late = document.createElement('pre');
    preB1Late.textContent = makeCallText('first-marker');
    mrB1Late.appendChild(preB1Late);
    turn1Wrap.appendChild(mrB1Late);

    await sleep(900);
    assert(calls.length === 1, `Part B stable-parent late-ID remount must stay blocked, got ${JSON.stringify(calls)}`);

    // A changing ID on the response must not hide the stable enclosing turn.
    // Keep the same user query and shell while the old response is replaced again.
    const mrB1WithOwnId = document.createElement('model-response');
    mrB1WithOwnId.setAttribute('data-response-id', 'old-response-remount');
    const preB1WithOwnId = document.createElement('pre');
    preB1WithOwnId.textContent = makeCallText('first-marker');
    mrB1WithOwnId.appendChild(preB1WithOwnId);
    mrB1Late.replaceWith(mrB1WithOwnId);
    await sleep(900);
    assert(calls.length === 1, `Changed response ID inside the old turn must not run again: ${JSON.stringify(calls)}`);

    const turn2Wrap = document.createElement('div');
    turn2Wrap.id = 'turn-2';
    const uqB2 = document.createElement('user-query');
    uqB2.textContent = 'Stable parent turn 2';
    const mrB2 = document.createElement('model-response');
    mrB2.id = 'resp-2';
    const preB2 = document.createElement('pre');
    preB2.textContent = makeCallText('second-marker');
    mrB2.appendChild(preB2);
    turn2Wrap.append(uqB2, mrB2);
    document.body.appendChild(turn2Wrap);

    const waitB2 = Date.now() + 3000;
    while (Date.now() < waitB2 && calls.length < 2) await sleep(40);
    assert(calls.length === 2 && calls[1] === 'second-marker', `Part B new turn-2 must execute second-marker, got ${JSON.stringify(calls)}`);
  });

  // Test 42 (Review4 P2 — late-id): Deferred early ID-less card wakes up and auto-executes once user-query + ID arrive later
  await runTest('Gemini direct observer wakes deferred early card once its user-query and response ID arrive later', async () => {
    window.__setMockPath('/app/fg-review4-late-id');
    const page = mountGeminiDom();
    setupGeminiAdapter();
    useToolStore.setState(state => ({
      ...state,
      availableTools: [{ name: 'webcodex.run_shell', description: 'Run shell', schema: '{}' }],
      enabledTools: new Set(['webcodex.run_shell']),
    }));
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoExecute: true, autoInsert: false, autoSubmit: false, autoExecuteDelay: 0 },
    }));
    initializeGeminiTurnGate();
    await automationService.initialize();
    startDirectMonitoring();

    const calls: string[] = [];
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (_name: string, args: any) => {
        const marker = String(args?.command ?? '');
        calls.push(marker);
        return `ok:${marker}`;
      },
    };

    const makeCallText = (command: string) =>
      [
        JSON.stringify({ type: 'function_call_start', name: 'webcodex.run_shell', call_id: 1 }),
        JSON.stringify({ type: 'parameter', key: 'project', value: '~p1' }),
        JSON.stringify({ type: 'parameter', key: 'command', value: command }),
        JSON.stringify({ type: 'function_call_end', call_id: 1 }),
      ].join('\n');

    // Round 1
    page.editor.textContent = 'First question';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));

    const uq1 = document.createElement('user-query');
    uq1.textContent = 'First question';
    const mr1 = document.createElement('model-response');
    mr1.id = 'resp-1';
    const pre1 = document.createElement('pre');
    pre1.textContent = makeCallText('first-marker');
    mr1.appendChild(pre1);
    document.body.append(uq1, mr1);

    const wait1 = Date.now() + 3000;
    while (Date.now() < wait1 && calls.length < 1) await sleep(30);
    assert(calls.length === 1 && calls[0] === 'first-marker', `Round 1 failed: ${JSON.stringify(calls)}`);

    // Round 2: submit, mount mr2 FIRST with NO id and NO uq2 -> deferred initially, then uq2 + mr2.id arrive
    page.editor.textContent = 'Second question';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));

    const mr2 = document.createElement('model-response');
    const pre2 = document.createElement('pre');
    pre2.textContent = makeCallText('second-marker');
    mr2.appendChild(pre2);
    document.body.appendChild(mr2);

    await sleep(120);
    const uq2 = document.createElement('user-query');
    uq2.textContent = 'Second question';
    document.body.insertBefore(uq2, mr2);
    mr2.id = 'resp-2';

    const wait2 = Date.now() + 3000;
    while (Date.now() < wait2 && calls.length < 2) await sleep(40);
    assert(
      calls.length === 2 && calls[1] === 'second-marker',
      `Deferred card must wake up and execute second-marker after uq2 + resp-2 arrive, got ${JSON.stringify(calls)}`,
    );
  });

  // Test 43 (Review4 P2 — redo-reused-pre): Explicit Redo reusing the EXACT same <pre> element rebinds and executes new call_id=1
  await runTest('Gemini direct observer executes new call_id=1 when explicit Redo reuses the exact same pre element', async () => {
    window.__setMockPath('/app/fg-review4-redo-reused-pre');
    const page = mountGeminiDom();
    setupGeminiAdapter();
    useToolStore.setState(state => ({
      ...state,
      availableTools: [{ name: 'webcodex.run_shell', description: 'Run shell', schema: '{}' }],
      enabledTools: new Set(['webcodex.run_shell']),
    }));
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoExecute: true, autoInsert: false, autoSubmit: false, autoExecuteDelay: 0 },
    }));
    initializeGeminiTurnGate();
    await automationService.initialize();
    startDirectMonitoring();

    const calls: string[] = [];
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (_name: string, args: any) => {
        const marker = String(args?.command ?? '');
        calls.push(marker);
        return `ok:${marker}`;
      },
    };

    const makeCallText = (command: string, complete: boolean) => {
      const lines = [
        JSON.stringify({ type: 'function_call_start', name: 'webcodex.run_shell', call_id: 1 }),
        JSON.stringify({ type: 'parameter', key: 'project', value: '~p1' }),
        JSON.stringify({ type: 'parameter', key: 'command', value: command }),
      ];
      if (complete) lines.push(JSON.stringify({ type: 'function_call_end', call_id: 1 }));
      return lines.join('\n');
    };

    page.editor.textContent = 'Run and Redo with reused pre';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));

    const uq1 = document.createElement('user-query');
    uq1.textContent = 'Run and Redo with reused pre';
    const mr1 = document.createElement('model-response');
    mr1.id = 'resp-redo-reuse';
    const pre1 = document.createElement('pre');
    pre1.textContent = makeCallText('first-marker', true);
    mr1.appendChild(pre1);
    document.body.append(uq1, mr1);

    const wait1 = Date.now() + 3000;
    while (Date.now() < wait1 && calls.length < 1) await sleep(30);
    assert(calls.length === 1 && calls[0] === 'first-marker', `Expected first-marker execution, got ${JSON.stringify(calls)}`);

    // Click Redo, then mutate the EXACT same pre1 element (partial -> complete)
    const redoBtn = document.createElement('button');
    redoBtn.type = 'button';
    redoBtn.setAttribute('aria-label', 'Redo');
    redoBtn.textContent = 'Redo';
    mr1.appendChild(redoBtn);
    redoBtn.click();

    pre1.textContent = makeCallText('second-marker', false);
    await sleep(60);
    pre1.textContent = makeCallText('second-marker', true);

    const wait2 = Date.now() + 3000;
    while (Date.now() < wait2 && calls.length < 2) await sleep(40);
    assert(
      calls.length === 2 && calls[1] === 'second-marker',
      `Explicit Redo reusing same <pre> must execute second-marker, got ${JSON.stringify(calls)}`,
    );
  });

  // Test 44 (Review5 P2): Repeated prompt text after an ID-less first turn is removed still executes a new response with an independent ID, while full-turn remount gaining a late ID stays blocked
  await runTest('Gemini direct observer executes repeated prompt with independent response ID even when prior ID-less turn was removed', async () => {
    window.__setMockPath('/app/fg-review5-repeat-idless-first');
    const page = mountGeminiDom();
    setupGeminiAdapter();
    useToolStore.setState(state => ({
      ...state,
      availableTools: [{ name: 'webcodex.run_shell', description: 'Run shell', schema: '{}' }],
      enabledTools: new Set(['webcodex.run_shell']),
    }));
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoExecute: true, autoInsert: false, autoSubmit: false, autoExecuteDelay: 0 },
    }));
    initializeGeminiTurnGate();
    await automationService.initialize();
    startDirectMonitoring();

    let calls: string[] = [];
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (_name: string, args: any) => {
        const marker = String(args?.command ?? '');
        calls.push(marker);
        return `ok:${marker}`;
      },
    };

    const makeCallText = (command: string, callId = 1) =>
      [
        JSON.stringify({ type: 'function_call_start', name: 'webcodex.run_shell', call_id: callId }),
        JSON.stringify({ type: 'parameter', key: 'project', value: '~p1' }),
        JSON.stringify({ type: 'parameter', key: 'command', value: command }),
        JSON.stringify({ type: 'function_call_end', call_id: callId }),
      ].join('\n');

    // Part A: ID-less Turn 1 removed + identical repeated prompt + new response with data-response-id="response-2"
    page.editor.textContent = '继续';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));

    const uq1 = document.createElement('user-query');
    uq1.textContent = '继续';
    const mr1 = document.createElement('model-response');
    const pre1 = document.createElement('pre');
    pre1.textContent = makeCallText('first-marker');
    const sharedExample = document.createElement('pre');
    sharedExample.textContent = 'gradle --version';
    mr1.append(sharedExample, pre1);
    document.body.append(uq1, mr1);

    const wait1 = Date.now() + 3000;
    while (Date.now() < wait1 && calls.length < 1) await sleep(30);
    assert(calls.length === 1 && calls[0] === 'first-marker', `Part A Round 1 failed: ${JSON.stringify(calls)}`);

    page.editor.textContent = '继续';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));

    uq1.remove();
    mr1.remove();

    const uq2 = document.createElement('user-query');
    uq2.textContent = '继续';
    const mr2 = document.createElement('model-response');
    mr2.setAttribute('data-response-id', 'response-2');
    const pre2 = document.createElement('pre');
    pre2.textContent = makeCallText('second-marker');
    mr2.append(sharedExample.cloneNode(true), pre2);
    document.body.append(uq2, mr2);

    const wait2 = Date.now() + 3000;
    while (Date.now() < wait2 && calls.length < 2) await sleep(40);
    assert(
      calls.length === 2 && calls[1] === 'second-marker',
      `Part A repeated prompt after ID-less turn removal must execute second-marker, got ${JSON.stringify(calls)}`,
    );

    // Part B (reverse control): Full-turn remount of ID-less Turn 1 gaining a late ID with identical block text stays blocked
    calls = [];
    document.querySelectorAll('user-query, model-response').forEach(el => el.remove());
    resetGeminiTurnGateForTests();
    performanceCleanup.clearAllCaches();
    window.__setMockPath('/app/fg-review5-full-remount-late-id');

    page.editor.textContent = '继续';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));

    const uqB1 = document.createElement('user-query');
    uqB1.textContent = '继续';
    const mrB1 = document.createElement('model-response');
    const preB1 = document.createElement('pre');
    const siblingCall = makeCallText('first-sibling', 2);
    preB1.textContent = [makeCallText('first-marker'), siblingCall].join('\n');
    mrB1.appendChild(preB1);
    document.body.append(uqB1, mrB1);

    const waitB1 = Date.now() + 3000;
    while (Date.now() < waitB1 && calls.length < 2) await sleep(30);
    assert(calls.join(',') === 'first-marker,first-sibling', `Part B Round 1 failed: ${JSON.stringify(calls)}`);

    page.editor.textContent = '第二步';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));

    uqB1.remove();
    mrB1.remove();

    const uqB1Remount = document.createElement('user-query');
    uqB1Remount.textContent = '继续';
    const mrB1Late = document.createElement('model-response');
    mrB1Late.setAttribute('data-response-id', 'response-1-late');
    const preB1Late = document.createElement('pre');
    preB1Late.textContent = makeCallText('first-marker');
    mrB1Late.appendChild(preB1Late);
    document.body.append(uqB1Remount, mrB1Late);

    await sleep(900);
    assert(calls.length === 2, `Part B full-turn remount gaining late ID must stay blocked, got ${JSON.stringify(calls)}`);

    // The same historical response can be reconstructed incrementally and with different JSON spacing.
    const replay = document.createElement('model-response');
    replay.setAttribute('data-response-id', 'response-1-late');
    const replayPre = document.createElement('pre');
    const replayLines = makeCallText('first-marker').replaceAll(':', ': ').split('\n');
    replayPre.textContent = replayLines.slice(0, -1).join('\n');
    replay.appendChild(replayPre);
    mrB1Late.replaceWith(replay);
    await sleep(100);
    replayPre.textContent = replayLines.join('\n');
    await sleep(700);
    replayPre.textContent += '\n' + siblingCall;
    await sleep(900);
    assert(calls.length === 2, `Part B partial historical replay must not execute: ${JSON.stringify(calls)}`);

    const uqB2 = document.createElement('user-query');
    uqB2.textContent = '第二步';
    const mrB2 = document.createElement('model-response');
    mrB2.setAttribute('data-response-id', 'response-2');
    const preB2 = document.createElement('pre');
    preB2.textContent = makeCallText('second-marker');
    mrB2.appendChild(preB2);
    document.body.append(uqB2, mrB2);

    const waitB2 = Date.now() + 3000;
    while (Date.now() < waitB2 && calls.length < 3) await sleep(40);
    assert(
      calls.join(',') === 'first-marker,first-sibling,second-marker',
      `Part B genuine Round 2 must execute second-marker, got ${JSON.stringify(calls)}`,
    );

    // Whitespace inside parameters is data, even when everything else about the calls matches.
    document.querySelectorAll('user-query, model-response').forEach(el => el.remove());
    resetGeminiTurnGateForTests();
    performanceCleanup.clearAllCaches();
    window.__setMockPath('/app/fg-repeat-literal-spaces');
    calls = [];
    for (const [index, command] of ["echo 'a b'", "echo 'a  b'"].entries()) {
      page.editor.textContent = '继续';
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';
      page.editor.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelectorAll('user-query, model-response').forEach(el => el.remove());
      const query = document.createElement('user-query');
      query.textContent = '继续';
      const reply = document.createElement('model-response');
      if (index === 1) reply.setAttribute('data-response-id', 'second');
      const pre = document.createElement('pre');
      pre.textContent = makeCallText(command);
      reply.appendChild(pre);
      document.body.append(query, reply);
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && calls.length <= index) await sleep(40);
      assert(calls.length === index + 1 && calls[index] === command, `Expected command ${JSON.stringify(command)}, got ${JSON.stringify(calls)}`);
    }
  });

  // Test 40: A hidden mirror copy inside div.query-content must not duplicate the Tool result
  await runTest('Expanded Tool result shows one copy per call when Gemini keeps a hidden mirror inside query-content', async () => {
    window.__setMockPath('/app/fg-mirror-expanded-count');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();

    const marker = 'CMD_A 17:26:57.300';
    const single = `<function_result call_id="1">\n${marker}\nline 2 with spaces\n  indented tail\n</function_result>`;
    const hits = (text: string, needle = marker) => text.split(needle).length - 1;

    // Manual Run + Insert path: the editor holds the payload exactly once and submits it once.
    assert(await adapter.insertText(single, { source: 'tool-result' }), 'manual insert must succeed');
    assert(await adapter.submitForm(), 'manual submit must succeed');
    assert(page.sentMessages.length === 1, `manual run/insert must submit once, got ${page.sentMessages.length}`);
    assert(hits(page.sentMessages[0]) === 1, `sent payload must carry one result, got ${hits(page.sentMessages[0])}`);

    type MirrorKind = 'plain-text' | 'none' | 'hidden-attr' | 'display-none' | 'aria-hidden' | 'visible-copy';
    const renderBubble = (text: string, mirror: MirrorKind, hiddenFirst = false) => {
      const bubble = document.createElement('user-query');
      const qc = document.createElement('div');
      qc.className = 'query-content';
      const shown = document.createElement('div');
      shown.className = 'query-text';
      shown.textContent = text;

      if (mirror === 'plain-text') {
        qc.textContent = text;
      } else if (mirror === 'none') {
        qc.appendChild(shown);
      } else {
        const copy = shown.cloneNode(true) as HTMLElement;
        if (mirror === 'hidden-attr') copy.hidden = true;
        if (mirror === 'display-none') copy.style.display = 'none';
        if (mirror === 'aria-hidden') copy.setAttribute('aria-hidden', 'true');
        qc.append(...(hiddenFirst ? [copy, shown] : [shown, copy]));
      }

      bubble.appendChild(qc);
      document.body.appendChild(bubble);
      assert(renderFunctionResult(qc, { current: false }) === true, `renderer must fold the ${mirror} bubble`);
      qc.querySelector<HTMLButtonElement>('.expand-button')!.click();
      return {
        qc,
        text: qc.querySelector<HTMLElement>('.function-result-content')?.textContent || '',
        labels: qc.querySelectorAll('.call-id').length,
      };
    };

    const plain = renderBubble(single, 'plain-text');
    assert(hits(plain.text) === 1 && plain.labels === 1, `plain text bubble must show one result, got ${hits(plain.text)}/${plain.labels}`);

    const noMirror = renderBubble(single, 'none');
    assert(hits(noMirror.text) === 1 && noMirror.labels === 1, `single-branch bubble must show one result, got ${hits(noMirror.text)}`);

    // Freshly sent bubble: what the user expands right after submit.
    const fresh = renderBubble(page.sentMessages[0], 'hidden-attr');
    assert(hits(fresh.text) === 1 && fresh.labels === 1, `fresh mirrored bubble must show one result, got ${hits(fresh.text)}/${fresh.labels}`);
    assert(
      fresh.text.includes(`${marker}\nline 2 with spaces\n  indented tail`),
      `multi-line output must be preserved verbatim, got ${JSON.stringify(fresh.text)}`,
    );

    // Historical load, mirror both after and before the visible branch.
    for (const [kind, hiddenFirst] of [
      ['hidden-attr', true],
      ['display-none', false],
      ['aria-hidden', false],
    ] as Array<[MirrorKind, boolean]>) {
      const history = renderBubble(single, kind, hiddenFirst);
      assert(
        hits(history.text) === 1 && history.labels === 1 && history.text.includes('indented tail'),
        `historical ${kind}${hiddenFirst ? ' (mirror first)' : ''} bubble must show one result, got ${hits(history.text)}/${history.labels}`,
      );
    }

    // No reliable copy evidence: keep both, never truncate silently.
    const ambiguous = renderBubble(single, 'visible-copy');
    assert(hits(ambiguous.text) === 2 && ambiguous.labels === 2, `visible duplicate without hidden evidence must be kept, got ${hits(ambiguous.text)}`);

    // Batched results, including two distinct call ids with identical output.
    const batch = [
      '<function_result call_id="1">',
      'SAME_OUTPUT',
      '</function_result>',
      '<function_result call_id="2">',
      'SAME_OUTPUT',
      '</function_result>',
    ].join('\n');
    const batched = renderBubble(batch, 'hidden-attr');
    assert(hits(batched.text, 'SAME_OUTPUT') === 2 && batched.labels === 2, `batched identical outputs must both render, got ${hits(batched.text, 'SAME_OUTPUT')}/${batched.labels}`);
    const sectionLabels = Array.from(batched.qc.querySelectorAll('.function-result-content .call-id')).map(el => el.textContent);
    assert(sectionLabels.join(',') === '1,2', `batched sections must keep call order and ids, got ${sectionLabels.join(',')}`);
  });

  await runTest('Gemini keeps other result nodes, line breaks and indentation when removing a hidden copy', async () => {
    const result = (body: string) => `<function_result call_id="1">${body}</function_result>`;
    const branch = (body: string, hidden = false) => {
      const element = document.createElement('div');
      element.textContent = result(body);
      element.hidden = hidden;
      return element;
    };
    const expand = (...nodes: (Node | string)[]) => {
      const block = document.createElement('div');
      block.className = 'query-content';
      block.append(...nodes);
      document.body.append(block);
      assert(renderFunctionResult(block, { current: false }), 'result bubble must render');
      block.querySelector<HTMLButtonElement>('.expand-button')!.click();
      return Array.from(block.querySelectorAll('.call-id')).length + '|' +
        block.querySelector('.function-result-content')!.textContent;
    };
    const group = document.createElement('div');
    group.append(branch('SECOND'), branch('SECOND', true));
    const mixed = expand(result('FIRST'), group, result('THIRD'));
    assert(mixed.startsWith('3|') && /FIRST[\s\S]*SECOND[\s\S]*THIRD/.test(mixed),
      `keep the results surrounding the hidden copy in order, got ${mixed}`);
    const distinct = expand(branch('part  one'), branch('part one', true));
    assert(distinct.startsWith('2|') && distinct.includes('part  one') && distinct.includes('part one'),
      `different tool output must survive whitespace comparison, got ${distinct}`);
    const multiline = document.createElement('div');
    const first = document.createElement('p');
    first.append('<function_result call_id="1">start', document.createElement('br'), '  indented');
    const last = document.createElement('p');
    last.textContent = 'end</function_result>';
    multiline.append(first, last);
    const copy = multiline.cloneNode(true) as HTMLElement;
    copy.hidden = true;
    const lines = expand(multiline, copy);
    assert(lines.startsWith('1|') && lines.includes('start\n  indented\nend'),
      `keep HTML line breaks and indentation in the visible body, got ${lines}`);
  });

  await runTest('Gemini screen-reader heading and visible query lines represent one saved message', async () => {
    const marker = 'MCP-ONCE 1234567890123';
    const result = `<function_result call_id="1">\n${marker}\n  second line\n\n</function_result>`;
    const check = (labelBody: string, visibleBody: string, expected: number) => {
      // Minimal structure from a saved Gemini bubble. The heading is visually clipped by
      // Angular CDK and includes the speaker name. Each native paragraph holds only one line.
      const block = document.createElement('div');
      block.className = 'query-content';
      block.innerHTML = '<div class="query-text"><h5 class="cdk-visually-hidden screen-reader-user-query-label"><span>你说</span></h5></div>';
      const queryText = block.querySelector('.query-text')!;
      const label = queryText.querySelector('h5')!;
      label.append(' ' + labelBody);
      for (const line of visibleBody.split('\n')) {
        const paragraph = document.createElement('p');
        paragraph.className = 'query-text-line';
        const part = document.createElement(line ? 'span' : 'br');
        if (line) part.textContent = line;
        paragraph.append(part);
        queryText.append(paragraph);
      }
      document.body.append(block);
      assert(renderFunctionResult(block, { current: false }), 'saved message should fold');
      block.querySelector<HTMLButtonElement>('.expand-button')!.click();
      const text = block.querySelector<HTMLElement>('.function-result-content')!.innerText;
      assert(block.querySelectorAll('.call-id').length === expected, `expected ${expected} result labels`);
      assert(text.split(marker).length - 1 === expected, `expected ${expected} timestamps in ${text}`);
      assert(text.includes(marker + '\n  second line'), 'preserve multiline output and indentation');
    };
    const single = '---\n' + result;
    const pair = single + '\n' + result;
    check(single, '\n\n' + single, 1);
    check(pair, pair, 2); // Two genuine results with identical ID and output.
    check(pair, single, 2); // Second result is still missing from the visible paragraphs.
    check(single, '', 1); // Only the accessibility heading has been populated.
  });

  // Test 41: Real execute -> insert -> submit -> expand counts one execution, one send and one display
  await runTest('Gemini auto execution and submit then expanding the mirrored bubble displays the result once', async () => {
    window.__setMockPath('/app/fg-mirror-auto-path');
    const page = mountGeminiDom();
    setupGeminiAdapter();
    useToolStore.setState(state => ({
      ...state,
      availableTools: [{ name: 'webcodex.run_shell', description: 'Run shell', schema: '{}' }],
      enabledTools: new Set(['webcodex.run_shell']),
    }));
    useUIStore.setState(state => ({
      ...state,
      preferences: {
        ...state.preferences,
        autoExecute: true,
        autoInsert: true,
        autoSubmit: true,
        autoExecuteDelay: 0,
        autoInsertDelay: 0,
        autoSubmitDelay: 0,
      },
    }));
    initializeGeminiTurnGate();
    await automationService.initialize();

    const executions: string[] = [];
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (_name: string, args: any) => {
        executions.push(String(args?.command ?? ''));
        return 'AUTO_OUTPUT first line\nsecond line';
      },
    };

    page.editor.textContent = 'Run the tool once';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));

    const response = document.createElement('model-response');
    const pre = document.createElement('pre');
    pre.setAttribute('data-block-id', 'mirror-auto-card');
    pre.textContent = [
      JSON.stringify({ type: 'function_call_start', name: 'webcodex.run_shell', call_id: 1 }),
      JSON.stringify({ type: 'parameter', key: 'project', value: '~p1' }),
      JSON.stringify({ type: 'parameter', key: 'command', value: 'echo mirror-auto' }),
      JSON.stringify({ type: 'function_call_end', call_id: 1 }),
    ].join('\n');
    response.appendChild(pre);
    document.body.appendChild(response);
    assert(renderFunctionCall(pre, { current: false }) === true, 'auto card must render');

    const waitSend = Date.now() + 5000;
    while (Date.now() < waitSend && page.sentMessages.length < 1) await sleep(50);
    await sleep(200);

    assert(executions.length === 1 && executions[0] === 'echo mirror-auto', `tool must execute once, got ${JSON.stringify(executions)}`);
    assert(page.sentMessages.length === 1, `result must auto-submit once, got ${page.sentMessages.length}`);
    const payload = page.sentMessages[0];
    assert((payload.match(/<function_result\b/g) || []).length === 1, `submitted payload must contain one result block: ${payload}`);

    // The page keeps a hidden copy of the bubble text next to the visible one.
    const bubble = document.createElement('user-query');
    const qc = document.createElement('div');
    qc.className = 'query-content';
    const shown = document.createElement('div');
    shown.className = 'query-text';
    shown.textContent = payload;
    const mirror = shown.cloneNode(true) as HTMLElement;
    mirror.hidden = true;
    qc.append(shown, mirror);
    bubble.appendChild(qc);
    document.body.appendChild(bubble);

    assert(renderFunctionResult(qc, { current: false }) === true, 'sent bubble must fold');
    qc.querySelector<HTMLButtonElement>('.expand-button')!.click();
    const content = qc.querySelector<HTMLElement>('.function-result-content')?.textContent || '';

    assert(content.split('AUTO_OUTPUT first line').length - 1 === 1, `expanded result must appear once, got ${JSON.stringify(content)}`);
    assert(content.split('second line').length - 1 === 1, `multi-line output must be preserved once, got ${JSON.stringify(content)}`);
    assert(qc.querySelectorAll('.call-id').length === 1, `expanded card must show one call label, got ${qc.querySelectorAll('.call-id').length}`);
    assert(qc.querySelector('.query-text') === null, 'hidden mirror branch must not survive the fold');
  });

  window.__testResults = results;
  window.__testsDone = true;
}

void main();
