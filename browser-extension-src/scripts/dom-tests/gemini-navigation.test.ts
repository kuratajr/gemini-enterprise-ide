// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import { GeminiAdapter } from '@src/plugins/adapters/gemini.adapter';
import { inputChips } from '@src/services/input-chips';
import { automationService } from '@src/services/automation.service';
import { stopStalledStreamDetection } from '@src/render_prescript/src/observer/stalledStreamHandler';
import {
  abruptlyEndedStreams,
  completedStreams,
  streamingObservers,
  streamingLastUpdated,
} from '@src/render_prescript/src/observer/streamObserver';
import { useUIStore } from '@src/stores/ui.store';
import { useToolStore } from '@src/stores/tool.store';
import { useAdapterStore } from '@src/stores/adapter.store';
import { renderFunctionCall, renderedFunctionBlocks, performanceCleanup } from '@src/render_prescript/src/renderer/functionBlock';
import { initializeGeminiTurnGate, resetGeminiTurnGateForTests } from '@src/render_prescript/src/provenance/geminiTurnGate';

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
    stopStalledStreamDetection();
    resetGeminiTurnGateForTests();
  }
}

async function main() {
  window.__setMockHost('gemini.google.com');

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

  // Test 31: Same-row sibling primary conversation button vs separate row menu button across titles, labels, testids, and timings
  await runTest('Gemini history row distinguishes sibling primary button from separate options menu regardless of title or conversation-options testid', async () => {
    const runRowCase = async (opts: {
      label: string;
      primaryTitle: string;
      menuLabel: string;
      menuTestId?: string;
      clickRole: 'primary' | 'menu';
      clickChild?: boolean;
      timing: 'in-flight' | 'post-complete';
      callId: number;
    }) => {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      initializeGeminiTurnGate();
      resetGeminiTurnGateForTests();
      useUIStore.setState(state => ({
        ...state,
        preferences: {
          ...state.preferences,
          autoInsertDelay: opts.timing === 'post-complete' ? 0.5 : 0,
        },
      }));
      await automationService.initialize();
      await automationService.updateAutomationStateOnWindow();

      const aside = document.createElement('aside');
      const row = document.createElement('div');
      row.setAttribute('role', 'listitem');
      row.setAttribute('data-test-id', 'conversation-row-shared');

      const primary = document.createElement('button');
      primary.setAttribute('aria-label', opts.primaryTitle);
      const primarySpan = document.createElement('span');
      primarySpan.textContent = opts.primaryTitle;
      primary.appendChild(primarySpan);

      const menu = document.createElement('button');
      menu.setAttribute('aria-label', opts.menuLabel);
      if (opts.menuTestId) menu.setAttribute('data-testid', opts.menuTestId);
      const menuIcon = document.createElement('span');
      menuIcon.textContent = '⋮';
      menu.appendChild(menuIcon);

      primary.addEventListener('click', (event) => {
        event.stopPropagation();
        window.history.pushState({}, '', `/app/existing-row-${opts.callId}`);
      });
      menu.addEventListener('click', (event) => {
        event.stopPropagation();
        menu.setAttribute('aria-expanded', 'true');
        queueMicrotask(() => window.history.pushState({}, '', `/app/assigned-row-${opts.callId}`));
      });

      row.append(primary, menu);
      aside.appendChild(row);
      document.body.appendChild(aside);

      page.editor.textContent = `Prompt for ${opts.label}`;
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';

      let calls = 0;
      let started = false;
      let completed = false;
      let releaseTool!: () => void;
      const held = new Promise<void>(resolve => { releaseTool = resolve; });
      const payload = `ROW_RESULT_${opts.callId}`;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async () => {
          calls++;
          started = true;
          if (opts.timing === 'in-flight') {
            await held;
          } else {
            await sleep(60);
          }
          completed = true;
          return payload;
        },
      };

      const resp = document.createElement('model-response');
      const pre = makeJsonlPre(`row-sibling-${opts.callId}`, 'run_shell', opts.callId, `echo ${opts.callId}`);
      resp.appendChild(pre);
      document.body.appendChild(resp);
      assert(renderFunctionCall(pre, { current: false }), `Card must render for ${opts.label}`);

      const readyDeadline = Date.now() + 2500;
      while (Date.now() < readyDeadline && !(opts.timing === 'in-flight' ? started : completed)) {
        await sleep(30);
      }
      assert(opts.timing === 'in-flight' ? started : completed, `Tool did not reach ${opts.timing} for ${opts.label}`);

      const target = opts.clickRole === 'primary'
        ? (opts.clickChild ? primarySpan : primary)
        : (opts.clickChild ? menuIcon : menu);
      target.click();
      if (opts.timing === 'in-flight') {
        await sleep(50);
        releaseTool();
      }

      const expectSend = opts.clickRole === 'menu';
      if (expectSend) {
        const sendDeadline = Date.now() + 4500;
        while (Date.now() < sendDeadline && page.sentMessages.length === 0) {
          await sleep(60);
        }
        assert(calls === 1, `Expected 1 tool call for ${opts.label}, got ${calls}`);
        assert(page.sentMessages.length === 1, `Expected 1 send for ${opts.label}, got ${page.sentMessages.length}`);
        assert(page.sentMessages[0].includes(payload), `Missing ${payload} for ${opts.label}`);
      } else {
        await sleep(1800);
        assert(calls === 1, `Expected 1 tool call for ${opts.label}, got ${calls}`);
        assert(page.sentMessages.length === 0, `Expected 0 sends for ${opts.label}, got ${page.sentMessages.length}`);
        assert(!(page.editor.textContent || '').includes(payload), `Cancelled payload leaked into editor for ${opts.label}`);
        const chip = document.getElementById('mcp-input-chips-host')?.shadowRoot?.querySelector('.chip');
        assert(!chip, `Cancelled chip remained for ${opts.label}`);
      }
      void adapter;
    };

    await runRowCase({ label: 'primary More options (in-flight)', primaryTitle: 'More options', menuLabel: 'Options', menuTestId: 'conversation-options', clickRole: 'primary', timing: 'in-flight', callId: 311 });
    await runRowCase({ label: 'primary Options via text child (post-complete)', primaryTitle: 'Options', menuLabel: 'Options', menuTestId: 'conversation-options', clickRole: 'primary', clickChild: true, timing: 'post-complete', callId: 312 });
    await runRowCase({ label: 'primary 选项 (in-flight)', primaryTitle: '选项', menuLabel: '选项', menuTestId: 'conversation-options', clickRole: 'primary', timing: 'in-flight', callId: 313 });
    await runRowCase({ label: 'menu Options with conversation-options testid (in-flight)', primaryTitle: 'Weather forecast', menuLabel: 'Options', menuTestId: 'conversation-options', clickRole: 'menu', timing: 'in-flight', callId: 314 });
    await runRowCase({ label: 'menu Actions menu via icon child (post-complete)', primaryTitle: 'Weather forecast', menuLabel: 'Actions menu', menuTestId: 'conversation-options', clickRole: 'menu', clickChild: true, timing: 'post-complete', callId: 315 });
    await runRowCase({ label: 'menu 选项 with conversation-options testid (in-flight)', primaryTitle: 'Weather forecast', menuLabel: '选项', menuTestId: 'conversation-options', clickRole: 'menu', timing: 'in-flight', callId: 316 });
  });

  // Test 32: History link destination and target tab attribution across in-flight and post-complete timings
  await runTest('Gemini history link distinguishes actual same-tab switch from cancelled click or target=_blank followed by platform ID assignment', async () => {
    const runLinkCase = async (opts: {
      label: string;
      mode: 'navigate' | 'cancelled' | 'blank';
      timing: 'in-flight' | 'post-complete';
      callId: number;
    }) => {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      initializeGeminiTurnGate();
      resetGeminiTurnGateForTests();
      useUIStore.setState(state => ({
        ...state,
        preferences: {
          ...state.preferences,
          autoInsertDelay: opts.timing === 'post-complete' ? 0.5 : 0,
        },
      }));
      await automationService.initialize();
      await automationService.updateAutomationStateOnWindow();

      const aside = document.createElement('aside');
      const link = document.createElement('a');
      const linkedPath = `/app/saved-link-${opts.callId}`;
      const assignedPath = `/app/assigned-link-${opts.callId}`;
      link.setAttribute('href', linkedPath);
      link.textContent = 'Saved conversation';
      if (opts.mode === 'blank') {
        link.setAttribute('target', '_blank');
      }
      link.addEventListener('click', (event) => {
        event.preventDefault();
        if (opts.mode === 'navigate') {
          window.history.pushState({}, '', linkedPath);
          return;
        }
        setTimeout(() => {
          if (window.location.pathname === '/app') {
            window.history.pushState({}, '', assignedPath);
          }
        }, 160);
      });
      aside.appendChild(link);
      document.body.appendChild(aside);

      page.editor.textContent = `Prompt for ${opts.label}`;
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';

      let calls = 0;
      let started = false;
      let completed = false;
      let releaseTool!: () => void;
      const held = new Promise<void>(resolve => { releaseTool = resolve; });
      const payload = `LINK_RESULT_${opts.callId}`;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async () => {
          calls++;
          started = true;
          if (opts.timing === 'in-flight') {
            await held;
          } else {
            await sleep(60);
          }
          completed = true;
          return payload;
        },
      };

      const resp = document.createElement('model-response');
      const pre = makeJsonlPre(`link-dest-${opts.callId}`, 'run_shell', opts.callId, `echo ${opts.callId}`);
      resp.appendChild(pre);
      document.body.appendChild(resp);
      assert(renderFunctionCall(pre, { current: false }), `Card must render for ${opts.label}`);

      const readyDeadline = Date.now() + 2500;
      while (Date.now() < readyDeadline && !(opts.timing === 'in-flight' ? started : completed)) {
        await sleep(30);
      }
      assert(opts.timing === 'in-flight' ? started : completed, `Tool did not reach ${opts.timing} for ${opts.label}`);

      link.click();
      const expectedPath = opts.mode === 'navigate' ? linkedPath : assignedPath;
      const routeDeadline = Date.now() + 1500;
      while (Date.now() < routeDeadline && window.location.pathname !== expectedPath) {
        await sleep(25);
      }
      assert(window.location.pathname === expectedPath, `Route did not reach ${expectedPath} for ${opts.label}`);

      if (opts.timing === 'in-flight') {
        releaseTool();
      }

      const expectSend = opts.mode !== 'navigate';
      if (expectSend) {
        const sendDeadline = Date.now() + 4500;
        while (Date.now() < sendDeadline && page.sentMessages.length === 0) {
          await sleep(60);
        }
        assert(calls === 1, `Expected 1 tool call for ${opts.label}, got ${calls}`);
        assert(page.sentMessages.length === 1, `Expected 1 send for ${opts.label}, got ${page.sentMessages.length}`);
        assert(page.sentMessages[0].includes(payload), `Missing ${payload} for ${opts.label}`);
      } else {
        await sleep(1800);
        assert(calls === 1, `Expected 1 tool call for ${opts.label}, got ${calls}`);
        assert(page.sentMessages.length === 0, `Expected 0 sends for ${opts.label}, got ${page.sentMessages.length}`);
        assert(!(page.editor.textContent || '').includes(payload), `Cancelled payload leaked into editor for ${opts.label}`);
        const chip = document.getElementById('mcp-input-chips-host')?.shadowRoot?.querySelector('.chip');
        assert(!chip, `Cancelled chip remained for ${opts.label}`);
      }
      void adapter;
    };

    await runLinkCase({ label: 'same-tab link switch (in-flight)', mode: 'navigate', timing: 'in-flight', callId: 321 });
    await runLinkCase({ label: 'cancelled link then platform ID (in-flight)', mode: 'cancelled', timing: 'in-flight', callId: 322 });
    await runLinkCase({ label: 'cancelled link then platform ID (post-complete)', mode: 'cancelled', timing: 'post-complete', callId: 323 });
    await runLinkCase({ label: 'target=_blank link then platform ID (in-flight)', mode: 'blank', timing: 'in-flight', callId: 324 });
    await runLinkCase({ label: 'target=_blank link then platform ID (post-complete)', mode: 'blank', timing: 'post-complete', callId: 325 });
  });

  window.__testResults = results;
  window.__testsDone = true;
}

void main();
