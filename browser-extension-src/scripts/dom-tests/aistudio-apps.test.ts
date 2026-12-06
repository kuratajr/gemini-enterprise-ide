// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import { AIStudioAdapter } from '@src/plugins/adapters/aistudio.adapter';
import {
  findAistudioAppsButtonInsertionPoint,
  findAistudioAppsInput,
  isAistudioAppsRoute,
  submitAistudioAppsInput,
} from '@src/plugins/adapters/aistudio-apps';
import { WEBSITE_CONFIGS } from '@src/render_prescript/src/core/config';
import { renderFunctionResult } from '@src/render_prescript/src/renderer/functionResult';
import {
  canAistudioAppsAutoExecute,
  initializeAistudioAppsTurnGate,
  isAistudioAppsHost,
  resetAistudioAppsTurnGateForTests,
} from '@src/render_prescript/src/provenance/aistudioAppsTurnGate';
import {
  __resetAistudioTurnGateForTests,
  initializeAistudioTurnGate,
  isAistudioHost,
} from '@src/render_prescript/src/provenance/aistudioTurnGate';
import {
  generateContentSignature,
  getPreviousExecution,
  storeExecutedFunction,
} from '@src/render_prescript/src/mcpexecute/storage';
import { renderFunctionCall, renderedFunctionBlocks } from '@src/render_prescript/src/renderer/functionBlock';
import { generateInstructionReminder } from '@src/components/sidebar/Instructions/instructionGeneratorCompact';
import { inputChips, isChipSubmitEnter } from '@src/services/input-chips';
import { automationService } from '@src/services/automation.service';
import { useUIStore } from '@src/stores/ui.store';
import { useToolStore } from '@src/stores/tool.store';
import { useAdapterStore } from '@src/stores/adapter.store';
import { useConnectionStore } from '@src/stores/connection.store';
import { contextBridge } from '@src/core/context-bridge';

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

const makeTrustedEvent = <T extends Event>(event: T): T => {
  (event as any).__simTrusted = true;
  return event;
};

interface MockAppsPage {
  editor: HTMLElement;
  buttonsRow: HTMLDivElement;
  chatPane: HTMLDivElement;
  sentMessages: string[];
  getSendButton: () => HTMLButtonElement | null;
  getStopButton: () => HTMLButtonElement | null;
  setStop: (stop: boolean) => void;
  monacoTextarea?: HTMLTextAreaElement;
}

/** Landing `/app/apps` composer (`ms-applet-generator-form` + `contenteditable` + dynamic Send button). */
function mountAistudioAppsDom(sendLabel = 'Send'): MockAppsPage {
  document.body.innerHTML = '';

  const chatPane = document.createElement('div');
  chatPane.className = 'apps-chat-pane';
  document.body.appendChild(chatPane);

  const form = document.createElement('ms-applet-generator-form');
  form.className = 'animating build-start-iteration';

  const inputContainer = document.createElement('div');
  inputContainer.className = 'input-container lost-focus';

  const wrapper = document.createElement('div');
  wrapper.className = 'prompt-input-wrapper row column';

  const textWrapper = document.createElement('div');
  textWrapper.className = 'text-wrapper';
  const autocomplete = document.createElement('ms-autocomplete-textarea');
  const acWrapper = document.createElement('div');
  acWrapper.className = 'textarea-autocomplete-wrapper';

  const editor = document.createElement('div');
  editor.className = 'textarea prompt-textarea';
  editor.setAttribute('role', 'textbox');
  editor.setAttribute('aria-multiline', 'true');
  editor.setAttribute('tabindex', '0');
  editor.setAttribute('contenteditable', 'plaintext-only');
  editor.setAttribute('aria-disabled', 'false');
  editor.setAttribute('placeholder', 'Describe an app and let Gemini do the rest');
  editor.setAttribute('aria-label', 'Describe an app and let Gemini do the rest');

  acWrapper.appendChild(editor);
  autocomplete.appendChild(acWrapper);
  textWrapper.appendChild(autocomplete);

  const buttonsRow = document.createElement('div');
  buttonsRow.className = 'buttons-row';

  wrapper.append(textWrapper, buttonsRow);
  inputContainer.appendChild(wrapper);
  form.appendChild(inputContainer);
  document.body.appendChild(form);

  const sentMessages: string[] = [];
  let sendBtn: HTMLButtonElement | null = null;
  let stopBtn: HTMLButtonElement | null = null;
  let stopMode = false;

  const readEditor = () => (editor.innerText || editor.textContent || '').replace(/\r\n/g, '\n');

  const syncButtons = () => {
    if (stopMode) {
      if (sendBtn) {
        sendBtn.remove();
        sendBtn = null;
      }
      if (!stopBtn) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'stop-button ms-button-icon';
        btn.setAttribute('aria-label', 'Stop generating');
        Object.assign(btn.style, { width: '36px', height: '36px', display: 'inline-block' });
        buttonsRow.appendChild(btn);
        stopBtn = btn;
      }
      return;
    }

    if (stopBtn) {
      stopBtn.remove();
      stopBtn = null;
    }

    const hasText = readEditor().trim().length > 0;
    if (hasText && !sendBtn) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mat-mdc-tooltip-trigger send-button running ms-button-icon ms-button-primary ng-star-inserted';
      btn.setAttribute('aria-label', sendLabel);
      Object.assign(btn.style, { width: '36px', height: '36px', display: 'inline-block' });
      btn.addEventListener('click', sendCurrent);
      buttonsRow.appendChild(btn);
      sendBtn = btn;
    } else if (!hasText && sendBtn) {
      sendBtn.remove();
      sendBtn = null;
    }
  };

  const sendCurrent = () => {
    if (stopMode) return;
    const payload = readEditor();
    if (!payload.trim()) return;
    sentMessages.push(payload);
    editor.textContent = '';
    syncButtons();
  };

  editor.addEventListener('input', syncButtons);
  editor.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter' && e.ctrlKey && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      sendCurrent();
    }
  });

  return {
    editor,
    buttonsRow,
    chatPane,
    sentMessages,
    getSendButton: () => sendBtn,
    getStopButton: () => stopBtn,
    setStop: (s: boolean) => {
      stopMode = s;
      syncButtons();
    },
  };
}

/** Workspace `/apps/<uuid>` DOM (`ms-code-assistant-chat` left-panel `textarea` + right-panel Monaco editor). */
function mountAistudioAppsWorkspaceDom(sendLabel = 'Send'): MockAppsPage {
  document.body.innerHTML = '';

  const rootContainer = document.createElement('div');
  rootContainer.className = 'container';

  const leftPanel = document.createElement('div');
  leftPanel.className = 'console-left-panel visible';
  const assistantChat = document.createElement('ms-code-assistant-chat');
  const innerContainer = document.createElement('div');
  innerContainer.className = 'container';

  const chatPane = document.createElement('div');
  chatPane.className = 'apps-chat-pane';

  const bottomContainer = document.createElement('div');
  bottomContainer.className = 'bottom-container';
  const inputContainer = document.createElement('div');
  inputContainer.className = 'input-container ng-star-inserted';

  const editor = document.createElement('textarea');
  editor.className = 'cdk-textarea-autosize ng-untouched ng-pristine ng-valid';
  editor.setAttribute('placeholder', 'Make changes, add new features, ask for anything');

  const buttonsRow = document.createElement('div');
  buttonsRow.className = 'buttons-row';
  const sendBtn = document.createElement('button');
  sendBtn.type = 'button';
  sendBtn.className = 'mat-mdc-tooltip-trigger send-button ms-button-icon ms-button-primary ng-star-inserted disabled';
  sendBtn.setAttribute('aria-label', sendLabel);
  sendBtn.disabled = true;
  Object.assign(sendBtn.style, { width: '36px', height: '36px', display: 'inline-block' });
  buttonsRow.appendChild(sendBtn);

  inputContainer.append(editor, buttonsRow);
  bottomContainer.appendChild(inputContainer);
  innerContainer.append(chatPane, bottomContainer);
  assistantChat.appendChild(innerContainer);
  leftPanel.appendChild(assistantChat);

  // Competing right-panel Monaco editor textarea (must NEVER be matched by findAistudioAppsInput)
  const codeEditor = document.createElement('div');
  codeEditor.className = 'code-editor ng-star-inserted';
  const consoleEditor = document.createElement('ms-console-editor');
  consoleEditor.className = 'visible';
  const monacoEditor = document.createElement('div');
  monacoEditor.className = 'monaco-editor no-user-select';
  monacoEditor.setAttribute('role', 'code');
  const monacoTextarea = document.createElement('textarea');
  monacoTextarea.className = 'inputarea monaco-mouse-cursor-text';
  monacoTextarea.setAttribute('aria-label', 'Editor content');
  monacoTextarea.setAttribute('role', 'textbox');
  monacoEditor.appendChild(monacoTextarea);
  consoleEditor.appendChild(monacoEditor);
  codeEditor.appendChild(consoleEditor);

  rootContainer.append(leftPanel, codeEditor);
  document.body.appendChild(rootContainer);

  const sentMessages: string[] = [];
  let stopBtn: HTMLButtonElement | null = null;
  let stopMode = false;

  const syncButtons = () => {
    if (stopMode) {
      sendBtn.style.display = 'none';
      if (!stopBtn) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'stop-button ms-button-icon';
        btn.setAttribute('aria-label', 'Stop generating');
        Object.assign(btn.style, { width: '36px', height: '36px', display: 'inline-block' });
        buttonsRow.appendChild(btn);
        stopBtn = btn;
      }
      return;
    }

    if (stopBtn) {
      stopBtn.remove();
      stopBtn = null;
    }
    sendBtn.style.display = 'inline-block';

    const hasText = editor.value.trim().length > 0;
    sendBtn.disabled = !hasText;
    if (hasText) sendBtn.classList.remove('disabled');
    else sendBtn.classList.add('disabled');
  };

  const sendCurrent = () => {
    if (stopMode || sendBtn.disabled) return;
    if (!editor.value.trim()) return;
    sentMessages.push(editor.value);
    editor.value = '';
    syncButtons();
  };

  editor.addEventListener('input', syncButtons);
  sendBtn.addEventListener('click', sendCurrent);
  editor.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter' && e.ctrlKey && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      sendCurrent();
    }
  });

  return {
    editor,
    buttonsRow,
    chatPane,
    sentMessages,
    getSendButton: () => (stopMode ? null : sendBtn),
    getStopButton: () => stopBtn,
    setStop: (s: boolean) => {
      stopMode = s;
      syncButtons();
    },
    monacoTextarea,
  };
}

function setupStoresAndAdapter(): AIStudioAdapter {
  const adapter = new AIStudioAdapter();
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
    availableTools: [
      { name: 'list_projects', description: 'List projects', schema: '{}' },
      { name: 'work_on_project', description: 'Work on project', schema: '{}' },
      { name: 'run_shell', description: 'Run shell', schema: '{}' },
    ],
    enabledTools: new Set(['list_projects', 'work_on_project', 'run_shell']),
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

const makeJsonlPre = (
  blockId: string,
  fnName: string,
  callId: number,
  params: Record<string, unknown>,
  complete = true,
): HTMLPreElement => {
  const pre = document.createElement('pre');
  pre.setAttribute('data-block-id', blockId);
  const lines = [JSON.stringify({ type: 'function_call_start', name: fnName, call_id: callId })];
  for (const [key, value] of Object.entries(params)) {
    lines.push(JSON.stringify({ type: 'parameter', key, value }));
  }
  if (complete) {
    lines.push(JSON.stringify({ type: 'function_call_end', call_id: callId }));
  }
  pre.textContent = lines.join('\n');
  return pre;
};

async function runTest(name: string, fn: () => Promise<void>) {
  try {
    localStorage.clear();
    renderedFunctionBlocks.clear();
    inputChips.teardown();
    automationService.cleanup();
    __resetAistudioTurnGateForTests();
    resetAistudioAppsTurnGateForTests();
    await fn();
    results.push({ name, pass: true });
  } catch (err: any) {
    results.push({ name, pass: false, error: err?.stack || String(err) });
  } finally {
    delete (window as any).mcpClient;
    delete (window as any).__mcpAutomationState;
    delete (window as any).__mcpToolEnablement;
    localStorage.clear();
    renderedFunctionBlocks.clear();
    inputChips.teardown();
    automationService.cleanup();
    __resetAistudioTurnGateForTests();
    resetAistudioAppsTurnGateForTests();
  }
}

async function main() {
  window.__setMockHost('aistudio.google.com');
  const sampleInstructions = `[SuperAssistant tools — call by emitting a fenced code block:]\n<system>\nHOW TO CALL A TOOL\n\`\`\`jsonl\n{"type": "function_call_start", "name": "get_tool_schema", "call_id": 1}\n{"type": "function_call_end", "call_id": 1}\n\`\`\`\n</system>`;

  // Test 1: /app/apps chip capture, plain Enter preservation, IME guard, and Ctrl+Enter flush+submit
  await runTest('/app/apps chip capture, plain Enter preservation, IME guard, and Ctrl+Enter submit', async () => {
    window.__setMockPath('/app/apps');
    const page = mountAistudioAppsDom();
    const adapter = setupStoresAndAdapter();

    assert(page.getSendButton() === null, 'Send button must be absent while editor is empty');
    const captured = await adapter.insertText(sampleInstructions, { source: 'instructions' });
    assert(captured === true, 'insertText should capture chip on /app/apps');
    assert(document.getElementById('mcp-input-chips-host') !== null, 'Chip bar host should be mounted');

    // Plain Enter and IME Ctrl+Enter must NOT trigger chip flush/submit
    page.editor.dispatchEvent(
      makeTrustedEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })),
    );
    const imeEv = makeTrustedEvent(
      new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true, bubbles: true, cancelable: true }),
    );
    page.editor.dispatchEvent(imeEv);
    assert(
      isChipSubmitEnter(
        { isTrusted: true, key: 'Enter', ctrlKey: true, shiftKey: false, metaKey: false, altKey: false, isComposing: false, keyCode: 229 },
        { allowCtrl: true },
      ) === false,
      'keyCode 229 IME must be rejected',
    );

    await sleep(350);
    assert(page.sentMessages.length === 0, `Plain Enter / IME must not submit, got ${page.sentMessages.length}`);

    // Trusted Ctrl+Enter flushes chip, mounts Send, clicks it, and submits once
    page.editor.dispatchEvent(
      makeTrustedEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })),
    );
    await sleep(500);
    assert(page.sentMessages.length === 1, `Expected 1 submit after Ctrl+Enter, got ${page.sentMessages.length}`);
    assert(page.sentMessages[0].includes('[SuperAssistant tools'), 'Submitted message must contain instructions');

    // Trusted macOS Cmd+Enter (metaKey: true) also flushes chip and submits once on /app/apps
    const capturedForCmd = await adapter.insertText(sampleInstructions, { source: 'instructions' });
    assert(capturedForCmd === true, 'insertText should capture second chip for Cmd+Enter test');
    page.editor.dispatchEvent(
      makeTrustedEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })),
    );
    await sleep(500);
    assert(page.sentMessages.length === 2, `Expected 2nd submit after Cmd+Enter, got ${page.sentMessages.length}`);
    assert(page.sentMessages[1].includes('[SuperAssistant tools'), 'Cmd+Enter submitted message must contain instructions');
  });

  // Test 2: Pre-typed draft + Send / Chinese 发送 click merge, strict route matching, and Monaco exclusion
  await runTest('/app/apps & /apps/<uuid> merge on Send / Chinese 发送, route matching, and Monaco exclusion', async () => {
    assert(isAistudioAppsRoute('/app/apps') === true, '/app/apps matches');
    assert(isAistudioAppsRoute('/apps/dd413b65-4b89-42ea-9aa9-2176234afbb1?showPreview=true&showAssistant=true') === true, '/apps/<uuid> matches');
    assert(isAistudioAppsRoute('/u/0/app/apps') === true, 'account-prefixed apps route matches');
    assert(isAistudioAppsRoute('/prompts/new_chat') === false, 'Playground new_chat excluded');
    assert(isAistudioAppsRoute('/app/prompts/123') === false, 'Playground named chat excluded');
    assert(isAistudioAppsRoute('/') === false, 'Root route excluded');

    for (const label of ['Send', '发送']) {
      inputChips.teardown();
      window.__setMockPath('/app/apps');
      const page = mountAistudioAppsDom(label);
      const adapter = setupStoresAndAdapter();

      await adapter.insertText(sampleInstructions, { source: 'instructions' });
      page.editor.textContent = 'Build a Pomodoro timer';
      page.editor.dispatchEvent(new Event('input', { bubbles: true }));
      const sendBtn = page.getSendButton();
      assert(sendBtn !== null, `Send button (${label}) should mount once draft is non-empty`);

      sendBtn!.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
      await sleep(500);
      assert(page.sentMessages.length === 1, `Expected 1 merged send (${label}), got ${page.sentMessages.length}`);
      assert(page.sentMessages[0].startsWith('Build a Pomodoro timer'), 'Draft must precede appended chip');
      assert(page.sentMessages[0].includes('[SuperAssistant tools'), 'Merged send must include instructions chip');
    }

    // Real workspace /apps/<uuid> DOM must be supported and exclude Monaco editor textarea
    inputChips.teardown();
    window.__setMockPath('/apps/dd413b65-4b89-42ea-9aa9-2176234afbb1');
    const ws = mountAistudioAppsWorkspaceDom('发送');
    const adapter = setupStoresAndAdapter();
    assert(adapter.isSupported() === true, 'AIStudioAdapter.isSupported() must return true on /apps/<uuid>');
    const picked = findAistudioAppsInput();
    assert(picked === ws.editor, 'findAistudioAppsInput must pick ms-code-assistant-chat textarea, never Monaco textarea');
    assert(picked !== ws.monacoTextarea, 'Monaco textarea must never be targeted');
  });

  // Test 3: Visible Stop before flush on /apps/<uuid> waits cleanly without prematurely flushing chips
  await runTest('/apps/<uuid> submitForm waits for Stop to clear before flushing chips', async () => {
    window.__setMockPath('/apps/wait-stop');
    const page = mountAistudioAppsWorkspaceDom();
    const adapter = setupStoresAndAdapter();

    await adapter.insertText('<function_result call_id="10">\nok\n</function_result>', { source: 'tool-result' });
    page.setStop(true);
    setTimeout(() => page.setStop(false), 300);

    const sent = await adapter.submitForm();
    assert(sent === true, 'Expected submitForm to succeed once Stop cleared');
    assert(page.sentMessages.length === 1, `Expected 1 send after Stop cleared, got ${page.sentMessages.length}`);
    assert(page.sentMessages[0].includes('call_id="10"'), 'Submitted payload must include flushed tool result');
    assert(page.monacoTextarea!.value === '', 'Monaco editor textarea must remain untouched');
  });

  // Test 4: Aborts cleanly without flushing/sending on user edit OR navigation while waiting on Stop
  await runTest('/apps/<uuid> submitForm aborts cleanly on user edit or navigation while waiting on Stop', async () => {
    {
      window.__setMockPath('/apps/edit-abort');
      const page = mountAistudioAppsWorkspaceDom();
      const adapter = setupStoresAndAdapter();
      const ta = page.editor as HTMLTextAreaElement;
      await adapter.insertText('<function_result call_id="11">\nok\n</function_result>', { source: 'tool-result' });
      page.setStop(true);

      setTimeout(() => {
        ta.value = 'User took over typing';
        page.setStop(false);
      }, 150);

      const sent = await adapter.submitForm();
      assert(sent === false, 'Expected submitForm to abort on user edit while waiting on Stop');
      assert(page.sentMessages.length === 0, 'Edited draft must not be auto-submitted');
      assert(!ta.value.includes('call_id="11"'), 'Chip must not be flushed after user edit');
    }
    {
      window.__setMockPath('/apps/nav-abort-1');
      const page = mountAistudioAppsWorkspaceDom();
      const adapter = setupStoresAndAdapter();
      const ta = page.editor as HTMLTextAreaElement;
      await adapter.insertText('<function_result call_id="12">\nok\n</function_result>', { source: 'tool-result' });
      page.setStop(true);

      setTimeout(() => {
        window.__setMockPath('/apps/nav-abort-2');
        page.setStop(false);
      }, 150);

      const sent = await adapter.submitForm();
      assert(sent === false, 'Expected submitForm to abort on route change while waiting on Stop');
      assert(page.sentMessages.length === 0, 'Must not submit into another app');
      assert(!ta.value.includes('call_id="12"'), 'Chip must not flush into another app');
    }
  });

  // Test 5: Post-flush transient Stop + whitespace normalization survives; persistent Stop refuses forced Ctrl+Enter
  await runTest('/apps/<uuid> survives post-flush Stop & whitespace normalization, and refuses forced submit while Stop active', async () => {
    {
      window.__setMockPath('/apps/post-flush-ws');
      const page = mountAistudioAppsWorkspaceDom();
      const adapter = setupStoresAndAdapter();
      const ta = page.editor as HTMLTextAreaElement;
      await adapter.insertText('<function_result call_id="13">\nLine A\n\nLine B\n</function_result>', { source: 'tool-result' });

      ta.addEventListener(
        'input',
        () => {
          page.setStop(true);
          ta.value = ta.value.replace(/\n+/g, '  ');
          setTimeout(() => page.setStop(false), 250);
        },
        { once: true },
      );

      const sent = await adapter.submitForm();
      assert(sent === true, 'Expected submitForm to survive transient post-flush Stop and whitespace collapse');
      assert(page.sentMessages.length === 1, `Expected 1 send, got ${page.sentMessages.length}`);
      assert(page.sentMessages[0].includes('Line A') && page.sentMessages[0].includes('Line B'), 'Result body preserved');
    }
    {
      window.__setMockPath('/apps/persistent-stop');
      const page = mountAistudioAppsWorkspaceDom();
      const ta = page.editor as HTMLTextAreaElement;
      ta.value = 'Pending payload';
      page.setStop(true);

      const sent = await submitAistudioAppsInput(320);
      assert(sent === false, 'submitAistudioAppsInput must return false and refuse Ctrl+Enter fallback while Stop active');
      assert(page.sentMessages.length === 0, 'Must not force-send while Stop control is visible');
    }
  });

  // Test 6: End-to-end /app/apps -> /apps/<uuid> (ms-code-assistant-chat + Monaco) two rounds auto-execute/insert/submit
  await runTest('/app/apps -> /apps/<uuid> two consecutive rounds auto-execute, auto-insert into left textarea, and auto-submit once each', async () => {
    window.__setMockPath('/app/apps');
    const landing = mountAistudioAppsDom();
    const adapter = setupStoresAndAdapter();
    initializeAistudioTurnGate();
    initializeAistudioAppsTurnGate();
    await automationService.initialize();

    await adapter.insertText(sampleInstructions, { source: 'instructions' });
    landing.editor.textContent = 'Inspect demo-project then open it';
    landing.editor.dispatchEvent(new Event('input', { bubbles: true }));
    landing.editor.dispatchEvent(
      makeTrustedEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })),
    );
    await sleep(450);
    assert(landing.sentMessages.length === 1, 'Initial /app/apps prompt sent');

    // Simulate SPA transition to real /apps/<uuid> workspace DOM (ms-code-assistant-chat + Monaco editor)
    window.__setMockPath('/apps/dd413b65-4b89-42ea-9aa9-2176234afbb1');
    window.dispatchEvent(new Event('popstate'));
    assert(adapter.isSupported() === true, 'Adapter must stay supported after transition to /apps/<uuid>');
    const appPage = mountAistudioAppsWorkspaceDom();

    let toolCalls = 0;
    const callNames: string[] = [];
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (name: string) => {
        toolCalls++;
        callNames.push(name);
        return `{"ok":true,"tool":"${name}"}`;
      },
    };

    const pre1 = makeJsonlPre('apps-r1', 'list_projects', 1, { filter: 'demo-project' });
    appPage.chatPane.appendChild(pre1);
    assert(renderFunctionCall(pre1, { current: false }), 'Round 1 card rendered');
    for (let i = 0; i < 20 && (toolCalls < 1 || appPage.sentMessages.length < 1); i++) {
      await sleep(150);
    }
    assert(toolCalls === 1 && callNames[0] === 'list_projects', `Round 1 auto-executed once, got ${callNames}`);
    assert(appPage.sentMessages.length === 1 && appPage.sentMessages[0].includes('list_projects'), 'Round 1 result auto-submitted once');
    assert(appPage.monacoTextarea!.value === '', 'Round 1 auto-insert must NOT write into Monaco editor');

    const pre2 = makeJsonlPre('apps-r2', 'work_on_project', 2, { project: 'demo-project' });
    appPage.chatPane.appendChild(pre2);
    assert(renderFunctionCall(pre2, { current: false }), 'Round 2 card rendered');
    for (let i = 0; i < 20 && (toolCalls < 2 || appPage.sentMessages.length < 2); i++) {
      await sleep(150);
    }
    assert(toolCalls === 2 && callNames[1] === 'work_on_project', `Round 2 auto-executed once without re-running Round 1, got ${callNames}`);
    assert(appPage.sentMessages.length === 2 && appPage.sentMessages[1].includes('work_on_project'), 'Round 2 result auto-submitted once');
    assert(appPage.monacoTextarea!.value === '', 'Round 2 auto-insert must NOT write into Monaco editor');
  });

  // Test 7: Historical replay blocked across reload, late partial->complete hydration, and SPA switch; manual Run keeps skipAutoDelivery
  await runTest('/apps/<uuid> historical replay blocked across reload/hydration/navigation while manual Run works locally', async () => {
    window.__setMockPath('/apps/hist-app-1');
    const page = mountAistudioAppsWorkspaceDom();
    const ta = page.editor as HTMLTextAreaElement;
    const preOld = makeJsonlPre('apps-hist-1', 'run_shell', 1, { command: 'echo old-1' });
    page.chatPane.appendChild(preOld);

    setupStoresAndAdapter();
    initializeAistudioAppsTurnGate();
    resetAistudioAppsTurnGateForTests();
    await automationService.initialize();

    let calls = 0;
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async () => {
        calls++;
        return 'ok';
      },
    };

    assert(renderFunctionCall(preOld, { current: false }), 'hist-1 rendered');

    // Late hydration partial -> complete without armed submission
    const preLate = makeJsonlPre('apps-hist-2', 'run_shell', 2, { command: 'echo late' }, false);
    page.chatPane.appendChild(preLate);
    assert(renderFunctionCall(preLate, { current: false }), 'late partial rendered');
    preLate.textContent = makeJsonlPre('apps-hist-2', 'run_shell', 2, { command: 'echo late' }, true).textContent;
    assert(renderFunctionCall(preLate, { current: false }), 'late complete rendered');

    await sleep(750);
    assert(calls === 0, `Reload/late historical cards must not auto-execute, got ${calls}`);

    // Manual Run executes locally without dispatching auto-delivery event or submitting
    let completionEvents = 0;
    const onComplete = () => completionEvents++;
    document.addEventListener('mcp:tool-execution-complete', onComplete);
    const manualBtn = document.querySelector<HTMLButtonElement>('.function-block[data-block-id="apps-hist-1"] .execute-button');
    assert(manualBtn !== null, 'Manual Run button must exist on historical card');
    manualBtn!.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    await sleep(200);
    document.removeEventListener('mcp:tool-execution-complete', onComplete);
    assert(calls === 1, `Manual Run on historical card should execute once, got ${calls}`);
    assert(completionEvents === 0, `Manual Run on historical card must emit 0 auto-delivery events, got ${completionEvents}`);
    assert(page.sentMessages.length === 0, 'Manual Run on historical card must not auto-submit');

    // Armed session disarms immediately upon switching to another /apps/<id2>
    ta.value = 'New question';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    page.getSendButton()!.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    await sleep(50);

    window.__setMockPath('/apps/hist-app-2');
    window.dispatchEvent(new Event('popstate'));
    const preSwitched = makeJsonlPre('apps-hist-3', 'run_shell', 3, { command: 'echo other-app' });
    page.chatPane.appendChild(preSwitched);
    assert(renderFunctionCall(preSwitched, { current: false }), 'switched-app card rendered');
    await sleep(750);
    assert(calls === 1, `Navigating to another /apps/<id> must disarm and block auto-execute, got ${calls}`);
  });

  // Test 8: Stale /app/apps landing localStorage must NOT block first-turn tools; Disable All & per-tool disable block /apps/<id>
  await runTest('Shared /app/apps localStorage ignored for new /apps/<id>, while Disable All & per-tool disable block auto-execute', async () => {
    window.__setMockPath('/app/apps');
    const landing = mountAistudioAppsDom();
    setupStoresAndAdapter();
    initializeAistudioAppsTurnGate();
    await automationService.initialize();

    const sig = generateContentSignature('list_projects', { filter: 'demo-project' });
    const key = `list_projects:1:${sig}`;
    localStorage.setItem(
      'mcp_url_based_function_history',
      JSON.stringify({
        'https://aistudio.google.com/app/apps': {
          [key]: { functionName: 'list_projects', callId: '1', contentSignature: sig, executedAt: Date.now(), params: { filter: 'demo-project' } },
        },
      }),
    );

    assert(getPreviousExecution('list_projects', '1', sig) === null, 'getPreviousExecution must ignore shared /app/apps landing bucket');
    storeExecutedFunction('list_projects', '1', { filter: 'demo-project' }, sig);

    // Arm on /app/apps -> /apps/fresh-app-id (real workspace DOM)
    landing.editor.textContent = 'Start fresh app';
    landing.editor.dispatchEvent(new Event('input', { bubbles: true }));
    landing.getSendButton()!.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    window.__setMockPath('/apps/fresh-app-id');
    window.dispatchEvent(new Event('popstate'));
    const page = mountAistudioAppsWorkspaceDom();

    let calls = 0;
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async () => {
        calls++;
        return 'ok';
      },
    };

    const preFresh = makeJsonlPre('fresh-1', 'list_projects', 1, { filter: 'demo-project' });
    page.chatPane.appendChild(preFresh);
    assert(renderFunctionCall(preFresh, { current: false }), 'fresh-1 rendered');
    await sleep(750);
    assert(calls === 1, `Shared /app/apps history and prior SPA runs must not block first tool on /apps/<id>, got ${calls}`);

    // Disable All blocks subsequent auto-execute and canAistudioAppsAutoExecute
    (window as any).__mcpToolEnablement = [];
    const probeEl = document.createElement('div');
    assert(canAistudioAppsAutoExecute(probeEl, 'work_on_project') === false, 'Disable All must block work_on_project');
    assert(canAistudioAppsAutoExecute(probeEl, 'get_tool_schema') === false, 'Disable All must block meta tools');

    const preDisabledAll = makeJsonlPre('disabled-all-1', 'work_on_project', 2, { project: 'demo-project' });
    page.chatPane.appendChild(preDisabledAll);
    assert(renderFunctionCall(preDisabledAll, { current: false }), 'disabled-all-1 rendered');
    await sleep(750);
    assert(calls === 1, `Disable All must prevent auto-execute, got ${calls}`);

    // Per-tool enable allows enabled tool, blocks disabled tool
    (window as any).__mcpToolEnablement = ['work_on_project'];
    assert(canAistudioAppsAutoExecute(probeEl, 'list_projects') === false, 'Disabled tool list_projects must stay blocked');
    assert(canAistudioAppsAutoExecute(probeEl, 'work_on_project') === true, 'Enabled tool work_on_project should pass');
  });

  // Test 8b: On the real /apps/<id> turn path, prefixed discovery meta-tools resolve locally and
  // never reach the server, a real server tool advertised under the same suffix is never
  // downgraded to the local meta-tool, and enablement/autoExecute gate execution and delivery.
  await runTest('/apps/<id> prefixed meta-tools execute locally, real same-suffix server tools stay remote, and enablement gates delivery', async () => {
    const origInit = contextBridge.initialize.bind(contextBridge);
    const origSendMessage = contextBridge.sendMessage.bind(contextBridge);
    const serverCalls: string[] = [];
    const clientCalls: string[] = [];

    (contextBridge as any).initialize = () => {};
    (contextBridge as any).sendMessage = async (target: string, type: string, payload: any) => {
      if (target === 'background' && type === 'mcp:call-tool') {
        serverCalls.push(payload.toolName);
        return { content: [{ type: 'text', text: `SERVER:${payload.toolName}` }] };
      }
      if (target === 'background' && type === 'connection:status-request') {
        return { status: 'connected', isConnected: true };
      }
      return {};
    };
    const { mcpClient } = await import('@src/core/mcp-client');
    await sleep(60); // Let McpClient's one-time requestInitialState() settle before scenarios reconfigure stores.
    const origCallTool = mcpClient.callTool.bind(mcpClient);
    (mcpClient as any).callTool = async (name: string, args: Record<string, unknown>) => {
      clientCalls.push(name);
      return origCallTool(name, args);
    };

    const chipCount = (): number =>
      document.getElementById('mcp-input-chips-host')?.shadowRoot?.querySelectorAll('.chip').length ?? 0;

    const runScenario = async (opts: {
      path: string;
      autoExecute: boolean;
      autoDiscovery: boolean;
      toolName: string;
      params: Record<string, unknown>;
      callId: number;
      availableTools: Array<{ name: string; description: string; schema: string }>;
      enabledTools: string[];
      expectDelivery: boolean;
    }) => {
      inputChips.teardown();
      automationService.cleanup();
      renderedFunctionBlocks.clear();
      __resetAistudioTurnGateForTests();
      clientCalls.length = 0;
      serverCalls.length = 0;

      window.__setMockPath(opts.path);
      const page = mountAistudioAppsWorkspaceDom();
      setupStoresAndAdapter();
      useConnectionStore.setState({ status: 'connected' });
      useUIStore.setState(state => ({
        ...state,
        preferences: {
          ...state.preferences,
          autoExecute: opts.autoExecute,
          autoDiscovery: opts.autoDiscovery,
          autoInsert: true,
          autoSubmit: true,
          autoExecuteDelay: 0,
          autoInsertDelay: 0,
          autoSubmitDelay: 0,
        },
      }));
      useToolStore.setState(state => ({
        ...state,
        availableTools: opts.availableTools,
        enabledTools: new Set(opts.enabledTools),
      }));
      resetAistudioAppsTurnGateForTests();
      initializeAistudioAppsTurnGate();
      (window as any).mcpClient = mcpClient;
      await automationService.initialize();

      const ta = page.editor as HTMLTextAreaElement;
      ta.value = `Test ${opts.toolName}`;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      page.getSendButton()!.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
      await sleep(80);
      assert(page.sentMessages.length === 1, `[${opts.toolName}] initial prompt must arm the active /apps turn`);
      const promptCount = page.sentMessages.length;

      const pre = makeJsonlPre(`apps-meta-${opts.callId}`, opts.toolName, opts.callId, opts.params);
      page.chatPane.appendChild(pre);
      assert(renderFunctionCall(pre, { current: false }), `[${opts.toolName}] card should render`);

      const deadline = Date.now() + (opts.expectDelivery ? 6000 : 1900);
      while (Date.now() < deadline) {
        if (opts.expectDelivery && page.sentMessages.length > promptCount) break;
        await sleep(50);
      }

      const sentReply = page.sentMessages[promptCount] || '';
      return {
        execCount: clientCalls.length,
        serverCalls: [...serverCalls],
        autoReturnCount: page.sentMessages.length - promptCount,
        sentReply,
        resultBlocks: (sentReply.match(/<function_result\b/g) || []).length,
        composerDraft: ta.value,
        chipCount: chipCount(),
      };
    };

    try {
      const discoveryTools = [
        { name: 'webcodex.run_shell', description: 'Run shell command.', schema: '{}' },
        { name: 'webcodex.read_files', description: 'Read files.', schema: '{}' },
      ];
      const discoveryEnabled = discoveryTools.map(t => t.name);

      // 1. Prefixed local discovery meta-tool, Auto Discovery ON + Auto Execute OFF:
      //    1 local execution, 1 returned result block, 0 server calls.
      const local = await runScenario({
        path: '/apps/meta-local-prefixed',
        autoExecute: false,
        autoDiscovery: true,
        toolName: 'webcodex.get_tool_schema',
        params: { names: ['webcodex.run_shell'] },
        callId: 201,
        availableTools: discoveryTools,
        enabledTools: discoveryEnabled,
        expectDelivery: true,
      });
      assert(
        local.execCount === 1 && local.serverCalls.length === 0,
        `Prefixed local meta-tool must execute once locally and never reach the server: ${JSON.stringify(local)}`,
      );
      assert(local.autoReturnCount === 1, `Prefixed local meta-tool must auto-return once: ${JSON.stringify(local)}`);
      assert(local.resultBlocks === 1 && local.sentReply.includes('call_id="201"'), `Expected 1 result block for call 201: ${local.sentReply}`);
      assert(local.sentReply.includes('webcodex.run_shell'), `Schema reply must carry the requested tool: ${local.sentReply}`);
      assert(local.composerDraft === '' && local.chipCount === 0, `Auto-return must not leave a draft or chip: ${JSON.stringify(local)}`);

      // 2. A real server tool advertised under the same suffix (published but disabled):
      //    0 executions, 0 returned results, and no local downgrade.
      const sameSuffixTools = [
        ...discoveryTools,
        { name: 'srv.get_tool_schema', description: 'Real server schema tool.', schema: '{}' },
      ];
      const serverDisabled = await runScenario({
        path: '/apps/meta-server-same-suffix-disabled',
        autoExecute: true,
        autoDiscovery: true,
        toolName: 'srv.get_tool_schema',
        params: { names: ['webcodex.run_shell'] },
        callId: 202,
        availableTools: sameSuffixTools,
        enabledTools: discoveryEnabled,
        expectDelivery: false,
      });
      assert(
        serverDisabled.execCount === 0 && serverDisabled.serverCalls.length === 0 && serverDisabled.autoReturnCount === 0,
        `Disabled real same-suffix server tool must stay blocked without local fallback: ${JSON.stringify(serverDisabled)}`,
      );

      // 3. Same real server tool enabled, Auto Discovery ON only (Auto Execute OFF): still 0/0.
      const serverDiscoveryOnly = await runScenario({
        path: '/apps/meta-server-discovery-only',
        autoExecute: false,
        autoDiscovery: true,
        toolName: 'srv.get_tool_schema',
        params: { names: ['webcodex.run_shell'] },
        callId: 203,
        availableTools: sameSuffixTools,
        enabledTools: [...discoveryEnabled, 'srv.get_tool_schema'],
        expectDelivery: false,
      });
      assert(
        serverDiscoveryOnly.execCount === 0 &&
          serverDiscoveryOnly.serverCalls.length === 0 &&
          serverDiscoveryOnly.autoReturnCount === 0,
        `Auto Discovery alone must not run a real server tool: ${JSON.stringify(serverDiscoveryOnly)}`,
      );

      // 4. Same tool enabled with Auto Execute ON: exactly 1 server call and 1 returned result block.
      const serverEnabled = await runScenario({
        path: '/apps/meta-server-enabled',
        autoExecute: true,
        autoDiscovery: true,
        toolName: 'srv.get_tool_schema',
        params: { names: ['webcodex.run_shell'] },
        callId: 204,
        availableTools: sameSuffixTools,
        enabledTools: [...discoveryEnabled, 'srv.get_tool_schema'],
        expectDelivery: true,
      });
      assert(serverEnabled.execCount === 1, `Enabled real server tool must execute once: ${JSON.stringify(serverEnabled)}`);
      assert(
        serverEnabled.serverCalls.join(',') === 'srv.get_tool_schema',
        `Enabled real server tool must reach the server exactly once: ${JSON.stringify(serverEnabled.serverCalls)}`,
      );
      assert(serverEnabled.autoReturnCount === 1 && serverEnabled.resultBlocks === 1, `Expected 1 returned block: ${JSON.stringify(serverEnabled)}`);
      assert(
        serverEnabled.sentReply.includes('call_id="204"') && serverEnabled.sentReply.includes('SERVER:srv.get_tool_schema'),
        `Result must carry the server payload for call 204: ${serverEnabled.sentReply}`,
      );

      // 5. Disable All: the prefixed meta-tool can neither execute nor return.
      const disabledAll = await runScenario({
        path: '/apps/meta-prefixed-disable-all',
        autoExecute: true,
        autoDiscovery: true,
        toolName: 'webcodex.get_tool_schema',
        params: { names: ['webcodex.run_shell'] },
        callId: 205,
        availableTools: discoveryTools,
        enabledTools: [],
        expectDelivery: false,
      });
      assert(
        disabledAll.execCount === 0 && disabledAll.serverCalls.length === 0 && disabledAll.autoReturnCount === 0,
        `Disable All must block prefixed meta-tools from executing or returning: ${JSON.stringify(disabledAll)}`,
      );
      assert(disabledAll.composerDraft === '' && disabledAll.chipCount === 0, `Disable All must leave no draft or chip: ${JSON.stringify(disabledAll)}`);
    } finally {
      (contextBridge as any).initialize = origInit;
      (contextBridge as any).sendMessage = origSendMessage;
      (mcpClient as any).callTool = origCallTool;
      mcpClient.cleanup();
      delete (window as any).__mcpAvailableToolNames;
    }
  });

  // Test 9: Failed callTool execution persists in history while pre-flight !isReady() and context-invalid do not
  await runTest('/apps/<uuid> failed callTool persists history while pre-flight !isReady and context-invalid do not', async () => {
    window.__setMockPath('/apps/fail-history');
    const page = mountAistudioAppsWorkspaceDom();
    (window as any).__mcpAutomationState = {
      autoExecute: false,
      autoInsert: false,
      autoSubmit: false,
      autoDiscovery: false,
    };

    const preFail = makeJsonlPre('apps-fail-1', 'run_shell', 50, { command: 'exit 1' });
    const preNotReady = makeJsonlPre('apps-notready-1', 'run_shell', 51, { command: 'echo nr' });
    const preCtxInvalid = makeJsonlPre('apps-ctx-1', 'run_shell', 52, { command: 'echo ctx' });
    page.chatPane.append(preFail, preNotReady, preCtxInvalid);

    renderFunctionCall(preFail, { current: false });
    renderFunctionCall(preNotReady, { current: false });
    renderFunctionCall(preCtxInvalid, { current: false });

    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async () => {
        throw new Error('Command exited with status 1');
      },
    };
    const failBtn = document.querySelector<HTMLButtonElement>('.function-block[data-block-id="apps-fail-1"] .execute-button');
    assert(failBtn !== null, 'apps-fail-1 Run button must exist');
    failBtn!.click();
    await sleep(80);

    const rawHistory = JSON.parse(localStorage.getItem('mcp_url_based_function_history') || '{}');
    const bucket = rawHistory[window.location.href] || {};
    const failEntries = Object.values(bucket).filter((e: any) => e.functionName === 'run_shell' && e.callId === '50');
    assert(failEntries.length === 1, `Failed callTool call_id=50 must be persisted, got ${failEntries.length}`);

    // Pre-flight !isReady()
    (window as any).mcpClient = { isReady: () => false, callTool: async () => 'unused' };
    document.querySelector<HTMLButtonElement>('.function-block[data-block-id="apps-notready-1"] .execute-button')!.click();
    await sleep(80);
    const bucketAfterNr = (JSON.parse(localStorage.getItem('mcp_url_based_function_history') || '{}')[window.location.href]) || {};
    const nrEntries = Object.values(bucketAfterNr).filter((e: any) => e.callId === '51');
    assert(nrEntries.length === 0, `Pre-flight !isReady must not persist history, got ${nrEntries.length}`);

    // Extension context invalidated
    let ctxEvents = 0;
    const onCtx = () => ctxEvents++;
    document.addEventListener('mcp:tool-execution-complete', onCtx);
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async () => {
        throw new Error('Extension context invalidated.');
      },
    };
    document.querySelector<HTMLButtonElement>('.function-block[data-block-id="apps-ctx-1"] .execute-button')!.click();
    await sleep(80);
    document.removeEventListener('mcp:tool-execution-complete', onCtx);
    assert(ctxEvents === 0, `Context-invalid failure must emit 0 auto-delivery events, got ${ctxEvents}`);
    const bucketAfterCtx = (JSON.parse(localStorage.getItem('mcp_url_based_function_history') || '{}')[window.location.href]) || {};
    const ctxEntries = Object.values(bucketAfterCtx).filter((e: any) => e.callId === '52');
    assert(ctxEntries.length === 0, `Context-invalid failure must not persist history, got ${ctxEntries.length}`);
  });

  // Test 10: Remind chip flushes cleanly on /apps/<id> + cold-load /apps/<id> -> Playground route isolation
  await runTest('/apps/<uuid> Remind chip merge + cold-load /apps to Playground gate isolation', async () => {
    window.__setMockPath('/app/apps');
    initializeAistudioTurnGate();
    initializeAistudioAppsTurnGate();

    assert(isAistudioAppsHost() === true, 'On /app/apps, isAistudioAppsHost must be true');
    assert(isAistudioHost() === false, 'On /app/apps, Playground isAistudioHost must be false');

    window.__setMockPath('/apps/remind-app');
    window.dispatchEvent(new Event('popstate'));
    assert(isAistudioAppsHost() === true, 'On /apps/<id>, isAistudioAppsHost must be true');
    assert(isAistudioHost() === false, 'On /apps/<id>, Playground isAistudioHost must be false');

    const page = mountAistudioAppsWorkspaceDom();
    const ta = page.editor as HTMLTextAreaElement;
    const adapter = setupStoresAndAdapter();
    assert(adapter.isSupported() === true, 'Adapter must support /apps/remind-app');

    const reminder = generateInstructionReminder(
      [
        { name: 'webcodex.list_projects', schema: '{}', description: 'List projects.' },
        { name: 'webcodex.run_shell', schema: '{}', description: 'Run shell.' },
      ],
      false,
    );
    assert(reminder.length > 0 && reminder.length < 750, `Expected compact reminder < 750 chars, got ${reminder.length}`);

    const ok = await adapter.insertText(reminder, { source: 'instructions', label: 'MCP Reminder' });
    assert(ok === true, 'Remind chip should capture on /apps/<id>');
    ta.value = 'Continue building the chart view';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    page.getSendButton()!.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    await sleep(500);
    assert(page.sentMessages.length === 1, `Expected 1 merged Remind send, got ${page.sentMessages.length}`);
    assert(page.sentMessages[0].startsWith('Continue building the chart view'), 'User draft should remain first');
    assert(page.sentMessages[0].includes('[MCP SuperAssistant reminder]'), 'Reminder body must be flushed');

    // SPA navigate from /apps/<id> to Playground /prompts/new_chat -> Playground gate active, Apps host false
    window.__setMockPath('/prompts/new_chat');
    window.dispatchEvent(new Event('popstate'));
    assert(isAistudioAppsHost() === false, 'After leaving /apps for Playground, isAistudioAppsHost must be false');
    assert(isAistudioHost() === true, 'After navigating from /apps to Playground, isAistudioHost must be true');
  });

  // Test 11: /app/apps MCP button lands in .actions-container next to ms-add-media-menu & /apps/<id> folds user tool results
  await runTest('/app/apps landing button targets .actions-container and /apps/<id> .bubble.user folds function_result', async () => {
    document.body.innerHTML = '';
    window.__setMockHost('aistudio.google.com');
    window.__setMockPath('/app/apps');

    const form = document.createElement('ms-applet-generator-form');
    const wrapper = document.createElement('div');
    wrapper.className = 'prompt-input-wrapper row column';
    const actions = document.createElement('div');
    actions.className = 'actions-container';
    const addMedia = document.createElement('ms-add-media-menu');
    const spacer = document.createElement('span');
    spacer.className = 'spacer';
    const modeSel = document.createElement('ms-mode-selector');
    actions.append(addMedia, spacer, modeSel);
    wrapper.appendChild(actions);
    form.appendChild(wrapper);
    document.body.appendChild(form);

    const insertion = findAistudioAppsButtonInsertionPoint();
    assert(insertion !== null, 'Expected button insertion point on /app/apps');
    assert(insertion!.container === actions, 'MCP button container must be .actions-container, not .prompt-input-wrapper');
    assert(insertion!.insertAfter === addMedia, 'MCP button must insert immediately after ms-add-media-menu');

    // Verify Workspace /apps/<id> selector and collapsing behavior
    const aistudioCfg = WEBSITE_CONFIGS.find(c => c.urlPattern === 'aistudio');
    assert(
      aistudioCfg?.config.function_result_selector?.includes('ms-code-assistant-chat .bubble.user'),
      'aistudio config must include ms-code-assistant-chat .bubble.user selector',
    );

    const chat = document.createElement('ms-code-assistant-chat');
    const bubble = document.createElement('div');
    bubble.className = 'bubble user ng-star-inserted';
    bubble.textContent = '<function_result call_id="1">hello apps result</function_result>';
    chat.appendChild(bubble);
    document.body.appendChild(chat);

    assert(renderFunctionResult(bubble, { current: false }) === true, 'Workspace user bubble tool result must render');
    const card = bubble.querySelector<HTMLElement>('.function-result-container');
    assert(card !== null, 'Expected collapsible .function-result-container inside .bubble.user');
    const expandBtn = card!.querySelector<HTMLButtonElement>('.expand-button');
    assert(expandBtn !== null, 'Expected expand button on collapsed tool result');
    expandBtn!.click();
    assert(card!.classList.contains('expanded'), 'Clicking expand button must expand result card');
    assert(
      card!.querySelector('.function-result-content')?.textContent?.includes('hello apps result'),
      'Expanded content must show tool result payload',
    );
  });

  // Test 12 (Round-3 P1): Tool started in AI Studio App A must not auto-send into App B after switching mid-execution or before submit
  await runTest('Tool started in AI Studio App A does not auto-send result into App B', async () => {
    // Subcase A: switch App A -> App B while mcpClient.callTool is in flight
    {
      window.__setMockPath('/apps/app-exec-switch-a');
      const page = mountAistudioAppsWorkspaceDom();
      setupStoresAndAdapter();
      initializeAistudioAppsTurnGate();
      resetAistudioAppsTurnGateForTests();
      await automationService.initialize();

      // Arm App A via real submission
      const ta = page.editor as HTMLTextAreaElement;
      ta.value = 'Run tool in app A';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.dispatchEvent(makeTrustedEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })));
      await sleep(100);
      const baselineSends = page.sentMessages.length;

      let resolveToolA!: (val: string) => void;
      let toolACalled = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: () => new Promise<string>(resolve => {
          toolACalled = true;
          resolveToolA = resolve;
        }),
      };

      const preA = makeJsonlPre('apps-exec-a-1', 'list_projects', 81, { filter: 'a' });
      page.chatPane.appendChild(preA);
      assert(renderFunctionCall(preA, { current: false }), 'App A card must render');

      const startDeadline = Date.now() + 2500;
      while (Date.now() < startDeadline && !toolACalled) {
        await sleep(50);
      }
      assert(toolACalled, 'Tool A must start executing in App A');

      // Switch to App B while Tool A is still executing
      window.__setMockPath('/apps/app-exec-switch-b');
      window.dispatchEvent(new Event('popstate'));
      const pageB = mountAistudioAppsWorkspaceDom();

      resolveToolA('APP_A_INFLIGHT_SECRET');
      await sleep(2200);

      assert(pageB.sentMessages.length === 0, `Tool started in App A must not auto-submit into App B, got ${pageB.sentMessages.length} sends`);
      assert(page.sentMessages.length === baselineSends, 'Old App A composer must not receive extra sends');
      assert(!(pageB.editor as HTMLTextAreaElement).value.includes('APP_A_INFLIGHT_SECRET'), 'App A result must not enter App B textarea');
    }

    // Subcase B: Tool A completes and inserts chip in App A, then user switches to App B before coalesced submit fires
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/apps/app-timer-switch-a');
      const pageA = mountAistudioAppsWorkspaceDom();
      setupStoresAndAdapter();
      initializeAistudioAppsTurnGate();
      resetAistudioAppsTurnGateForTests();
      await automationService.initialize();

      const ta = pageA.editor as HTMLTextAreaElement;
      ta.value = 'Trigger app A';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.dispatchEvent(makeTrustedEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })));
      await sleep(100);

      let toolADone = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async () => {
          toolADone = true;
          return 'APP_A_QUEUED_SECRET';
        },
      };

      const preA = makeJsonlPre('apps-timer-a-1', 'list_projects', 82, { filter: 'a2' });
      pageA.chatPane.appendChild(preA);
      assert(renderFunctionCall(preA, { current: false }), 'App A timer card must render');
      const doneDeadline = Date.now() + 2500;
      while (Date.now() < doneDeadline && !toolADone) {
        await sleep(40);
      }
      assert(toolADone, 'Tool A should complete before switching');
      await sleep(150);

      // Switch to App B before coalesced submit (1000ms + 800ms) fires
      window.__setMockPath('/apps/app-timer-switch-b');
      window.dispatchEvent(new Event('popstate'));
      const pageB = mountAistudioAppsWorkspaceDom();
      await sleep(2200);

      assert(pageB.sentMessages.length === 0, `Queued App A result must not auto-submit into App B, got ${pageB.sentMessages.length} sends`);
    }
  });

  // Test 13 (Round-3 P2): First-turn formal ID allocation (/app/apps -> /apps/<uuid>) during autoInsertDelay preserves tool result
  await runTest('AI Studio Apps first-turn formal ID allocation (/app/apps -> /apps/<uuid>) preserves completed tool result', async () => {
    window.__setMockPath('/app/apps');
    const landing = mountAistudioAppsDom();
    setupStoresAndAdapter();
    initializeAistudioTurnGate();
    initializeAistudioAppsTurnGate();
    resetAistudioAppsTurnGateForTests();
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoInsertDelay: 0.45 },
    }));
    await automationService.initialize();
    await automationService.updateAutomationStateOnWindow();

    // Arm first turn on /app/apps
    landing.editor.textContent = 'Build app with tool';
    landing.editor.dispatchEvent(new Event('input', { bubbles: true }));
    landing.editor.dispatchEvent(
      makeTrustedEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })),
    );
    await sleep(120);

    let toolResolved = false;
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async () => {
        await sleep(80);
        toolResolved = true;
        return 'APPS_FIRST_TURN_ID_OK';
      },
    };

    // Render card while URL is still /app/apps
    const pre = makeJsonlPre('apps-first-turn-1', 'list_projects', 83, { filter: 'first' });
    document.body.appendChild(pre);
    assert(renderFunctionCall(pre, { current: false }), 'First-turn apps card must render');

    // Wait for tool execution to complete on /app/apps, then allocate formal UUID during autoInsertDelay
    const resolveDeadline = Date.now() + 2500;
    while (Date.now() < resolveDeadline && !toolResolved) {
      await sleep(40);
    }
    assert(toolResolved, 'First-turn apps tool should have completed on /app/apps');
    await sleep(120);

    window.__setMockPath('/apps/first-turn-uuid-999');
    window.dispatchEvent(new Event('popstate'));
    const appPage = mountAistudioAppsWorkspaceDom();
    const currentPrompt = document.createElement('div');
    currentPrompt.className = 'bubble user';
    currentPrompt.textContent = 'Build app with tool';
    appPage.chatPane.append(currentPrompt);

    const sendDeadline = Date.now() + 4500;
    while (Date.now() < sendDeadline && appPage.sentMessages.length === 0) {
      await sleep(80);
    }
    assert(appPage.sentMessages.length === 1, `Expected 1 auto-submit after /app/apps -> /apps/<uuid> with current .bubble.user, got ${appPage.sentMessages.length}`);
    assert(appPage.sentMessages[0].includes('APPS_FIRST_TURN_ID_OK'), `Missing APPS_FIRST_TURN_ID_OK: ${appPage.sentMessages[0]}`);

    // Subcase B (Bug 2 guard): Workspace mounting unrelated historical .bubble.user must still invalidate migration
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app/apps');
      const landing2 = mountAistudioAppsDom();
      setupStoresAndAdapter();
      initializeAistudioTurnGate();
      initializeAistudioAppsTurnGate();
      resetAistudioAppsTurnGateForTests();
      useUIStore.setState(state => ({
        ...state,
        preferences: { ...state.preferences, autoInsertDelay: 0.45 },
      }));
      await automationService.initialize();
      await automationService.updateAutomationStateOnWindow();

      landing2.editor.textContent = 'Build fresh weather dashboard';
      landing2.editor.dispatchEvent(new Event('input', { bubbles: true }));
      landing2.editor.dispatchEvent(
        makeTrustedEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })),
      );
      await sleep(120);

      let tool2Resolved = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async () => {
          await sleep(80);
          tool2Resolved = true;
          return 'APPS_STALE_SHOULD_BLOCK';
        },
      };

      const pre2 = makeJsonlPre('apps-first-turn-hist-block', 'list_projects', 830, { filter: 'hist' });
      document.body.appendChild(pre2);
      assert(renderFunctionCall(pre2, { current: false }), 'Second landing card must render');

      const resolveDeadline2 = Date.now() + 2500;
      while (Date.now() < resolveDeadline2 && !tool2Resolved) {
        await sleep(40);
      }
      assert(tool2Resolved, 'Second landing tool should complete on /app/apps');
      await sleep(120);

      window.__setMockPath('/apps/existing-unrelated-uuid-888');
      window.dispatchEvent(new Event('popstate'));
      const foreignPage = mountAistudioAppsWorkspaceDom();
      const foreignBubble = document.createElement('div');
      foreignBubble.className = 'bubble user';
      foreignBubble.textContent = 'Unrelated archived inventory app prompt';
      foreignPage.chatPane.append(foreignBubble);

      await sleep(1800);
      assert(
        foreignPage.sentMessages.length === 0,
        `Unrelated historical workspace .bubble.user must block stale submit, got ${foreignPage.sentMessages.length}`,
      );
    }

    // Subcase C (Bug 2 P2): Multiline current prompt rendered with <br> in .bubble.user must preserve result
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app/apps');
      const landingBr = mountAistudioAppsDom();
      setupStoresAndAdapter();
      initializeAistudioTurnGate();
      initializeAistudioAppsTurnGate();
      resetAistudioAppsTurnGateForTests();
      useUIStore.setState(state => ({
        ...state,
        preferences: { ...state.preferences, autoInsertDelay: 0.45 },
      }));
      await automationService.initialize();
      await automationService.updateAutomationStateOnWindow();

      landingBr.editor.textContent = 'Build a weather app\nShow rain totals';
      landingBr.editor.dispatchEvent(new Event('input', { bubbles: true }));
      landingBr.editor.dispatchEvent(
        makeTrustedEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })),
      );
      await sleep(120);

      let toolBrResolved = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async () => {
          await sleep(80);
          toolBrResolved = true;
          return 'APPS_BR_MULTILINE_OK';
        },
      };

      const preBr = makeJsonlPre('apps-first-turn-br-1', 'list_projects', 831, { filter: 'br' });
      document.body.appendChild(preBr);
      assert(renderFunctionCall(preBr, { current: false }), 'Multiline landing card must render');
      const brDeadline = Date.now() + 2500;
      while (Date.now() < brDeadline && !toolBrResolved) {
        await sleep(40);
      }
      assert(toolBrResolved, 'Multiline landing tool should complete on /app/apps');
      await sleep(120);

      window.__setMockPath('/apps/first-turn-br-uuid-991');
      window.dispatchEvent(new Event('popstate'));
      const brPage = mountAistudioAppsWorkspaceDom();
      const brBubble = document.createElement('div');
      brBubble.className = 'bubble user';
      brBubble.append('Build a weather app', document.createElement('br'), 'Show rain totals');
      brPage.chatPane.append(brBubble);

      const brSendDeadline = Date.now() + 4500;
      while (Date.now() < brSendDeadline && brPage.sentMessages.length === 0) {
        await sleep(80);
      }
      assert(brPage.sentMessages.length === 1, `Expected 1 auto-submit for <br> multiline .bubble.user, got ${brPage.sentMessages.length}`);
      assert(brPage.sentMessages[0].includes('APPS_BR_MULTILINE_OK'), `Missing APPS_BR_MULTILINE_OK: ${brPage.sentMessages[0]}`);
    }

    // Subcases D & E (Bug 2 P1): Historical prompt extending or prefixing current prompt must block stale submit
    for (const [caseIdx, currentText, historicalText] of [
      [0, 'Build a weather app', 'Build a weather app for the old client'],
      [1, 'Build a weather app for the new client', 'Build a weather app'],
    ] as const) {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app/apps');
      const landingPfx = mountAistudioAppsDom();
      setupStoresAndAdapter();
      initializeAistudioTurnGate();
      initializeAistudioAppsTurnGate();
      resetAistudioAppsTurnGateForTests();
      useUIStore.setState(state => ({
        ...state,
        preferences: { ...state.preferences, autoInsertDelay: 0.45 },
      }));
      await automationService.initialize();
      await automationService.updateAutomationStateOnWindow();

      landingPfx.editor.textContent = currentText;
      landingPfx.editor.dispatchEvent(new Event('input', { bubbles: true }));
      landingPfx.editor.dispatchEvent(
        makeTrustedEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })),
      );
      await sleep(120);

      let toolPfxResolved = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async () => {
          await sleep(80);
          toolPfxResolved = true;
          return 'APPS_PREFIX_SHOULD_BLOCK';
        },
      };

      const prePfx = makeJsonlPre(`apps-first-turn-pfx-${caseIdx}`, 'list_projects', 832 + caseIdx, { filter: `pfx-${caseIdx}` });
      document.body.appendChild(prePfx);
      assert(renderFunctionCall(prePfx, { current: false }), `Prefix case ${caseIdx} landing card must render`);
      const pfxDeadline = Date.now() + 2500;
      while (Date.now() < pfxDeadline && !toolPfxResolved) {
        await sleep(40);
      }
      assert(toolPfxResolved, `Prefix case ${caseIdx} tool should complete on /app/apps`);
      await sleep(120);

      window.__setMockPath(`/apps/existing-prefix-uuid-${caseIdx}`);
      window.dispatchEvent(new Event('popstate'));
      const pfxPage = mountAistudioAppsWorkspaceDom();
      const pfxBubble = document.createElement('div');
      pfxBubble.className = 'bubble user';
      pfxBubble.textContent = historicalText;
      pfxPage.chatPane.append(pfxBubble);

      await sleep(1800);
      assert(
        pfxPage.sentMessages.length === 0,
        `Prefix case ${caseIdx} (${historicalText}) must block stale submit, got ${pfxPage.sentMessages.length}`,
      );
    }

    // Subcase F (P1): Historical prompt containing literal <system> after current prompt text
    // (both raw and folded by renderFunctionResult) must NEVER match submittedPrompts.
    for (const [sysCaseIdx, historicalSystemText, foldBubble] of [
      [0, 'Build a weather app\n<system>historical system note</system>', false],
      [1, 'Build a weather app\n<system>historical system note</system>', true],
    ] as const) {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app/apps');
      const landingSys = mountAistudioAppsDom();
      setupStoresAndAdapter();
      initializeAistudioTurnGate();
      initializeAistudioAppsTurnGate();
      resetAistudioAppsTurnGateForTests();
      useUIStore.setState(state => ({
        ...state,
        preferences: { ...state.preferences, autoInsertDelay: 0.45 },
      }));
      await automationService.initialize();
      await automationService.updateAutomationStateOnWindow();

      landingSys.editor.textContent = 'Build a weather app';
      landingSys.editor.dispatchEvent(new Event('input', { bubbles: true }));
      landingSys.editor.dispatchEvent(
        makeTrustedEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })),
      );
      await sleep(120);

      let toolSysResolved = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async () => {
          await sleep(80);
          toolSysResolved = true;
          return 'APPS_LITERAL_SYSTEM_SHOULD_BLOCK';
        },
      };

      const preSys = makeJsonlPre(`apps-first-turn-sys-${sysCaseIdx}`, 'list_projects', 835 + sysCaseIdx, { filter: `sys-${sysCaseIdx}` });
      document.body.appendChild(preSys);
      assert(renderFunctionCall(preSys, { current: false }), `Literal <system> case ${sysCaseIdx} landing card must render`);
      const sysDeadline = Date.now() + 2500;
      while (Date.now() < sysDeadline && !toolSysResolved) {
        await sleep(40);
      }
      assert(toolSysResolved, `Literal <system> case ${sysCaseIdx} tool should complete on /app/apps`);
      await sleep(120);

      window.__setMockPath(`/apps/existing-literal-system-${sysCaseIdx}`);
      window.dispatchEvent(new Event('popstate'));
      const sysPage = mountAistudioAppsWorkspaceDom();
      const sysBubble = document.createElement('div');
      sysBubble.className = 'bubble user';
      sysBubble.textContent = historicalSystemText;
      sysPage.chatPane.append(sysBubble);
      if (foldBubble) {
        renderFunctionResult(sysBubble, { current: false });
      }

      await sleep(1800);
      assert(
        sysPage.sentMessages.length === 0,
        `Literal <system> historical bubble (fold=${foldBubble}) must block stale submit, got ${sysPage.sentMessages.length}`,
      );
    }

    // Subcase G (P1 positive control): Legitimate current turn with merged <system> instructions
    // rendered and folded by renderFunctionResult must still preserve and auto-submit result.
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app/apps');
      const landingMerged = mountAistudioAppsDom();
      setupStoresAndAdapter();
      initializeAistudioTurnGate();
      initializeAistudioAppsTurnGate();
      resetAistudioAppsTurnGateForTests();
      useUIStore.setState(state => ({
        ...state,
        preferences: { ...state.preferences, autoInsertDelay: 0.45 },
      }));
      await automationService.initialize();
      await automationService.updateAutomationStateOnWindow();

      const mergedPrompt =
        'Build a weather app\n\n---\n[SuperAssistant tools]\n<system>You have real tools via MCP SuperAssistant.</system>';
      landingMerged.editor.textContent = mergedPrompt;
      landingMerged.editor.dispatchEvent(new Event('input', { bubbles: true }));
      landingMerged.editor.dispatchEvent(
        makeTrustedEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })),
      );
      await sleep(120);

      let toolMergedResolved = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async () => {
          await sleep(80);
          toolMergedResolved = true;
          return 'APPS_MERGED_SYSTEM_OK';
        },
      };

      const preMerged = makeJsonlPre('apps-first-turn-merged-sys', 'list_projects', 839, { filter: 'merged' });
      document.body.appendChild(preMerged);
      assert(renderFunctionCall(preMerged, { current: false }), 'Merged <system> landing card must render');
      const mergedDeadline = Date.now() + 2500;
      while (Date.now() < mergedDeadline && !toolMergedResolved) {
        await sleep(40);
      }
      assert(toolMergedResolved, 'Merged <system> tool should complete on /app/apps');
      await sleep(120);

      window.__setMockPath('/apps/first-turn-merged-sys-999');
      window.dispatchEvent(new Event('popstate'));
      const mergedPage = mountAistudioAppsWorkspaceDom();
      const mergedBubble = document.createElement('div');
      mergedBubble.className = 'bubble user';
      mergedBubble.textContent = mergedPrompt;
      mergedPage.chatPane.append(mergedBubble);
      renderFunctionResult(mergedBubble, { current: false });

      const mergedSendDeadline = Date.now() + 4500;
      while (Date.now() < mergedSendDeadline && mergedPage.sentMessages.length === 0) {
        await sleep(80);
      }
      assert(
        mergedPage.sentMessages.length === 1,
        `Expected 1 auto-submit for legitimate folded <system> prompt, got ${mergedPage.sentMessages.length}`,
      );
      assert(
        mergedPage.sentMessages[0].includes('APPS_MERGED_SYSTEM_OK'),
        `Missing APPS_MERGED_SYSTEM_OK: ${mergedPage.sentMessages[0]}`,
      );
    }
  });

  // Test 14 (Round-4): Apps /app/apps -> opening existing /apps/<id> & Apps A -> B -> A via in-page link must cancel
  await runTest('AI Studio Apps blocks old /app/apps result when opening existing app and detects in-page A -> B -> A', async () => {
    // Subcase A: /app/apps tool running -> user clicks link to open existing /apps/existing-app
    {
      window.__setMockPath('/app/apps');
      const landing = mountAistudioAppsDom();
      setupStoresAndAdapter();
      initializeAistudioTurnGate();
      initializeAistudioAppsTurnGate();
      resetAistudioAppsTurnGateForTests();
      await automationService.initialize();

      landing.editor.textContent = 'Start new app';
      landing.editor.dispatchEvent(new Event('input', { bubbles: true }));
      landing.editor.dispatchEvent(
        makeTrustedEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })),
      );
      await sleep(100);

      let resolveTool!: (v: string) => void;
      let started = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: () => new Promise<string>(resolve => {
          started = true;
          resolveTool = resolve;
        }),
      };

      const pre = makeJsonlPre('apps-open-hist-1', 'list_projects', 84, { filter: 'landing' });
      document.body.appendChild(pre);
      assert(renderFunctionCall(pre, { current: false }), 'Landing card must render');
      const startDeadline = Date.now() + 2500;
      while (Date.now() < startDeadline && !started) {
        await sleep(40);
      }
      assert(started, 'Landing tool must start');

      const appLink = document.createElement('a');
      appLink.href = '/apps/existing-uuid-777';
      appLink.addEventListener('click', e => {
        e.preventDefault();
        window.__setMockPath('/apps/existing-uuid-777');
      });
      document.body.appendChild(appLink);
      appLink.click();
      const existingWs = mountAistudioAppsWorkspaceDom();

      resolveTool('APPS_OLD_LANDING_LEAK');
      await sleep(1800);
      assert(existingWs.sentMessages.length === 0, `Old /app/apps result must not send into existing app, got ${existingWs.sentMessages.length}`);
    }

    // Subcase B: /apps/app-a -> /apps/app-b -> /apps/app-a via in-page links without popstate
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/apps/app-aba-a');
      const pageA = mountAistudioAppsWorkspaceDom();
      setupStoresAndAdapter();
      initializeAistudioTurnGate();
      initializeAistudioAppsTurnGate();
      resetAistudioAppsTurnGateForTests();
      await automationService.initialize();

      const ta = pageA.editor as HTMLTextAreaElement;
      ta.value = 'Run in app A';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.dispatchEvent(makeTrustedEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })));
      await sleep(100);
      const baseSends = pageA.sentMessages.length;

      let resolveA!: (v: string) => void;
      let startedA = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: () => new Promise<string>(resolve => {
          startedA = true;
          resolveA = resolve;
        }),
      };

      const preA = makeJsonlPre('apps-aba-1', 'list_projects', 85, { filter: 'aba' });
      pageA.chatPane.appendChild(preA);
      assert(renderFunctionCall(preA, { current: false }), 'App A card must render');
      const startDeadline = Date.now() + 2500;
      while (Date.now() < startDeadline && !startedA) {
        await sleep(40);
      }
      assert(startedA, 'App A tool must start');

      const toB = document.createElement('a');
      toB.href = '/apps/app-aba-b';
      toB.addEventListener('click', e => {
        e.preventDefault();
        window.__setMockPath('/apps/app-aba-b');
      });
      const toA = document.createElement('a');
      toA.href = '/apps/app-aba-a';
      toA.addEventListener('click', e => {
        e.preventDefault();
        window.__setMockPath('/apps/app-aba-a');
      });
      document.body.append(toB, toA);
      toB.click();
      toA.click();

      resolveA('APPS_ABA_LEAK');
      await sleep(1800);
      assert(pageA.sentMessages.length === baseSends, `Apps A -> B -> A via in-page links must cancel stale submit, got ${pageA.sentMessages.length - baseSends} extra sends`);
    }
  });

  // Test 15 (Round-4): Cross-mode AI Studio Apps <-> Playground navigation must neither pollute history nor leak chips
  await runTest('AI Studio Apps <-> Playground cross-mode navigation blocks result delivery, history pollution, and chip leaks', async () => {
    // Subcase A: Tool starts in Apps (/apps/cross-app-1), user navigates to Playground (/prompts/cross-pg-1) while running
    {
      window.__setMockPath('/apps/cross-app-1');
      const appPage = mountAistudioAppsWorkspaceDom();
      const adapter = setupStoresAndAdapter();
      initializeAistudioTurnGate();
      initializeAistudioAppsTurnGate();
      __resetAistudioTurnGateForTests();
      resetAistudioAppsTurnGateForTests();
      await automationService.initialize();

      const ta = appPage.editor as HTMLTextAreaElement;
      ta.value = 'Run in apps before switching to playground';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.dispatchEvent(makeTrustedEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })));
      await sleep(100);

      let resolveAppTool!: (v: string) => void;
      let started = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: () => new Promise<string>(resolve => {
          started = true;
          resolveAppTool = resolve;
        }),
      };

      const preApp = makeJsonlPre('cross-app-card-1', 'list_projects', 86, { filter: 'cross' });
      appPage.chatPane.appendChild(preApp);
      assert(renderFunctionCall(preApp, { current: false }), 'Apps card must render');
      const startDeadline = Date.now() + 2500;
      while (Date.now() < startDeadline && !started) {
        await sleep(40);
      }
      assert(started, 'Apps tool must start');

      // Switch to Playground /prompts/cross-pg-1 while Apps tool is still running
      window.__setMockPath('/prompts/cross-pg-1');
      window.dispatchEvent(new Event('popstate'));
      resolveAppTool('APPS_TO_PLAYGROUND_SECRET');
      await sleep(500);

      const rawHistory = JSON.parse(localStorage.getItem('mcp_url_based_function_history') || '{}');
      const pgBucket = rawHistory['https://aistudio.google.com/prompts/cross-pg-1'] || {};
      assert(Object.keys(pgBucket).length === 0, `Apps execution must not pollute Playground history, got ${JSON.stringify(pgBucket)}`);
      void adapter;
    }

    // Subcase B: Tool-result chip captured in Apps (/apps/cross-app-2), user navigates to Playground (/prompts/cross-pg-2) and sends manually
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/apps/cross-app-2');
      mountAistudioAppsWorkspaceDom();
      const adapter = setupStoresAndAdapter();
      initializeAistudioTurnGate();
      initializeAistudioAppsTurnGate();
      __resetAistudioTurnGateForTests();
      resetAistudioAppsTurnGateForTests();

      await adapter.insertText('<function_result call_id="87">APPS_CHIP_LEAK</function_result>', { source: 'tool-result' });

      // Switch to Playground composer DOM
      window.__setMockPath('/prompts/cross-pg-2');
      window.dispatchEvent(new Event('popstate'));
      document.body.innerHTML = '';
      const box = document.createElement('div');
      box.className = 'prompt-box-container';
      const pgTa = document.createElement('textarea');
      pgTa.className = 'textarea';
      pgTa.setAttribute('aria-label', 'Enter a prompt');
      const runBtn = document.createElement('button');
      runBtn.type = 'submit';
      const sentInPg: string[] = [];
      runBtn.addEventListener('click', () => sentInPg.push(pgTa.value));
      box.append(pgTa, runBtn);
      document.body.appendChild(box);

      pgTa.value = 'Hello Playground';
      pgTa.dispatchEvent(new Event('input', { bubbles: true }));
      runBtn.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
      await sleep(450);
      assert(sentInPg.length === 1, 'Manual send in Playground should run');
      assert(!sentInPg[0].includes('APPS_CHIP_LEAK'), `Stale Apps chip leaked into Playground send: ${sentInPg[0]}`);
    }
  });

  window.__testResults = results;
  window.__testsDone = true;
}

void main();
