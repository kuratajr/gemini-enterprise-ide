/**
 * Native Multi-Task Agents Rail & Click-to-Inspect Live Chat Drawer for
 * `business.gemini.google` (Lit open Shadow DOM) and `gemini.google.com` (Angular Light DOM).
 *
 * Mounts an isolated open ShadowRoot sibling directly after the host page's `Agents`
 * (or `Gems` / `Recent`) left-sidebar item without mutating, removing, or reparenting
 * any Google Lit/Angular nodes. Falls back to a compact bottom-left dock when the left
 * sidebar is collapsed and at least one agent is active.
 */

import {
  collectShadowRoots,
  createDeepShadowObserver,
  type DeepShadowObserverHandle,
} from '../utils/shadowDomTraversal';

export type NativeAgentsSite = 'business' | 'gemini';
export type NativeAgentsLocale = 'en' | 'vi';

export const NATIVE_AGENTS_RAIL_HOST_ID = 'mcp-native-agents-rail-host';
export const NATIVE_AGENT_DRAWER_HOST_ID = 'mcp-agent-live-drawer-host';

export const SWARM_STORAGE_KEY = 'mcp_ge_swarm_v1';
export const UI_LANGUAGE_STORAGE_KEY = 'mcp_ui_language';
const SWARM_WINDOW_MODE_STORAGE_KEY = 'mcp_swarm_window_mode';
const ACTIVE_ACCOUNT_EMAIL_STORAGE_KEY = 'mcp_ge_active_account_email';

const ELEMENT_NODE = 1;
const DOCUMENT_FRAGMENT_NODE = 11;
const MAX_PREVIEW_LINE_CHARS = 96;
const RAIL_RECONCILE_DEBOUNCE_MS = 220;
const DRAWER_REFRESH_INTERVAL_MS = 1200;
const RAIL_ACTIVE_POLL_INTERVAL_MS = 4000;
const RAIL_IDLE_POLL_INTERVAL_MS = 10000;
const MAX_VISIBLE_AGENTS = 16;

const SPAWN_MODEL_OPTIONS: ReadonlyArray<{ value: string; labelEn: string; labelVi: string }> = [
  { value: '', labelEn: 'Auto', labelVi: 'Tự động' },
  { value: 'Gemini 2.5 Pro', labelEn: 'Gemini 2.5 Pro', labelVi: 'Gemini 2.5 Pro' },
  { value: 'Gemini 2.5 Flash', labelEn: 'Gemini 2.5 Flash', labelVi: 'Gemini 2.5 Flash' },
  { value: 'Thinking', labelEn: 'Thinking', labelVi: 'Thinking' },
];

export interface NativeAgentItem {
  id: string;
  kind: 'chat' | 'cli';
  name: string;
  role?: string;
  model?: string;
  status: string;
  brief?: string;
  livePreview?: string;
  currentActivity?: string;
  lastReportSnippet?: string;
  lastError?: string;
  chatUrl?: string;
  worktreeBranch?: string;
  updatedAt?: number;
  createdAt?: number;
}

export interface AgentStatusMeta {
  label: string;
  color: string;
  pulse: boolean;
}

interface StorageChangeRecord {
  oldValue?: unknown;
  newValue?: unknown;
}

interface RawSwarmWorker {
  name?: unknown;
  role?: unknown;
  brief?: unknown;
  model?: unknown;
  requestedModel?: unknown;
  selectedModel?: unknown;
  status?: unknown;
  livePreview?: unknown;
  currentActivity?: unknown;
  lastReportSnippet?: unknown;
  lastError?: unknown;
  chatUrl?: unknown;
  worktreePath?: unknown;
  worktreeBranch?: unknown;
  updatedAt?: unknown;
  createdAt?: unknown;
}

interface RawHubRun {
  runId?: unknown;
  id?: unknown;
  name?: unknown;
  role?: unknown;
  engine?: unknown;
  model?: unknown;
  status?: unknown;
  brief?: unknown;
  task?: unknown;
  prompt?: unknown;
  currentActivity?: unknown;
  livePreview?: unknown;
  lastLine?: unknown;
  summary?: unknown;
  error?: unknown;
  lastError?: unknown;
  worktreeBranch?: unknown;
  worktreePath?: unknown;
  createdAt?: unknown;
  startedAt?: unknown;
  updatedAt?: unknown;
  finishedAt?: unknown;
}

interface RailCopy {
  sectionTitle: string;
  spawnBtnTitle: string;
  stopAll: string;
  stopping: string;
  emptyHint: string;
  dockRunningSingular: string;
  dockRunningPlural: string;
  spawnPlaceholder: string;
  spawnCountLabel: string;
  spawnModelLabel: string;
  spawnLaunch: string;
  spawnLaunching: string;
  spawnCancel: string;
  spawnNeedBrief: string;
  spawnOk: (count: number) => string;
  spawnErr: string;
  signInBadge: string;
  kindChat: string;
  kindCli: string;
  openChat: string;
  stopAgent: string;
  closeDrawerTitle: string;
  authCalloutTitle: string;
  authCalloutBody: string;
  focusSignIn: string;
  briefSummary: string;
  briefEmpty: string;
  liveOutputTitle: string;
  liveLogsTitle: string;
  liveWaiting: string;
  liveLoadingLogs: string;
  liveNoLogs: string;
  followupPlaceholder: string;
  followupSend: string;
  followupSending: string;
  followupSent: string;
  followupErr: string;
  agentNotFound: string;
}

const COPY_EN: RailCopy = {
  sectionTitle: 'Multi-Task Agents',
  spawnBtnTitle: 'Spawn parallel agents',
  stopAll: 'Stop All',
  stopping: 'Stopping...',
  emptyHint: 'No active agents · Click + to launch',
  dockRunningSingular: 'agent running',
  dockRunningPlural: 'agents running',
  spawnPlaceholder: 'Task brief (1 line per agent, or repeat ×N)...',
  spawnCountLabel: 'Count',
  spawnModelLabel: 'Model',
  spawnLaunch: 'Launch',
  spawnLaunching: 'Launching...',
  spawnCancel: 'Cancel',
  spawnNeedBrief: 'Enter a task brief first.',
  spawnOk: count => `Spawned ${count} agent${count > 1 ? 's' : ''}`,
  spawnErr: 'Unable to spawn agents.',
  signInBadge: 'Sign in',
  kindChat: 'New Chat',
  kindCli: 'CLI',
  openChat: 'Open Chat',
  stopAgent: 'Stop',
  closeDrawerTitle: 'Close (Esc)',
  authCalloutTitle: 'Google account selection needed',
  authCalloutBody:
    'This background agent was redirected to Google sign-in / account chooser. Click below to focus its tab and pick your account.',
  focusSignIn: 'Focus to Sign In',
  briefSummary: 'Assigned Task (Brief)',
  briefEmpty: 'No task brief recorded.',
  liveOutputTitle: 'Live Chat Output',
  liveLogsTitle: 'Live CLI Logs',
  liveWaiting: 'Waiting for agent output...',
  liveLoadingLogs: 'Loading live logs...',
  liveNoLogs: 'No log output yet.',
  followupPlaceholder: 'Send follow-up instruction to this agent...',
  followupSend: 'Send',
  followupSending: 'Sending...',
  followupSent: 'Follow-up delivered.',
  followupErr: 'Failed to deliver follow-up.',
  agentNotFound: 'Agent is no longer present in the roster.',
};

const COPY_VI: RailCopy = {
  sectionTitle: 'Tác vụ Agents',
  spawnBtnTitle: 'Mở nhanh các Agent song song',
  stopAll: 'Dừng hết',
  stopping: 'Đang dừng...',
  emptyHint: 'Chưa có agent · Bấm + để mở mới',
  dockRunningSingular: 'agent đang chạy',
  dockRunningPlural: 'agent đang chạy',
  spawnPlaceholder: 'Nhập việc cho agent (mỗi dòng 1 việc, hoặc nhân bản ×N)...',
  spawnCountLabel: 'Số lượng',
  spawnModelLabel: 'Mô hình',
  spawnLaunch: 'Chạy',
  spawnLaunching: 'Đang mở...',
  spawnCancel: 'Hủy',
  spawnNeedBrief: 'Vui lòng nhập yêu cầu công việc trước.',
  spawnOk: count => `Đã mở ${count} agent`,
  spawnErr: 'Không thể khởi chạy agent.',
  signInBadge: 'Chọn TK',
  kindChat: 'New Chat',
  kindCli: 'CLI',
  openChat: 'Mở Chat',
  stopAgent: 'Dừng',
  closeDrawerTitle: 'Đóng (Esc)',
  authCalloutTitle: 'Cần chọn tài khoản Google',
  authCalloutBody:
    'Agent nền này đang dừng ở màn hình chọn tài khoản Google. Bấm nút bên dưới để mở tab và chọn tài khoản của bạn.',
  focusSignIn: 'Mở chọn tài khoản',
  briefSummary: 'Nhiệm vụ được giao (Brief)',
  briefEmpty: 'Chưa có mô tả nhiệm vụ.',
  liveOutputTitle: 'Nội dung Chat trực tiếp',
  liveLogsTitle: 'Nhật ký CLI trực tiếp',
  liveWaiting: 'Đang chờ phản hồi từ agent...',
  liveLoadingLogs: 'Đang tải nhật ký trực tiếp...',
  liveNoLogs: 'Chưa có dữ liệu log.',
  followupPlaceholder: 'Gửi chỉ dẫn tiếp theo cho agent này...',
  followupSend: 'Gửi',
  followupSending: 'Đang gửi...',
  followupSent: 'Đã gửi chỉ dẫn cho agent.',
  followupErr: 'Không thể gửi chỉ dẫn.',
  agentNotFound: 'Agent không còn trong danh sách.',
};

function getCopy(locale: NativeAgentsLocale): RailCopy {
  return locale === 'vi' ? COPY_VI : COPY_EN;
}

function getBrowserApi(): any {
  const api = (globalThis as any).browser ?? (globalThis as any).chrome;
  return api;
}

function normalizeLocale(raw: unknown): NativeAgentsLocale {
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'vi' || normalized.startsWith('vi-') || normalized.startsWith('vi_')) {
      return 'vi';
    }
    if (normalized === 'en' || normalized.startsWith('en-') || normalized.startsWith('en_')) {
      return 'en';
    }
  }
  return 'en';
}

function asOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asOptionalTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) return num;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function cleanInlineText(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateSafe(text: string, maxLen: number = MAX_PREVIEW_LINE_CHARS): string {
  if (maxLen <= 1) return text.slice(0, Math.max(0, maxLen));
  if (text.length <= maxLen) return text;
  let cut = maxLen - 1;
  // Avoid splitting a UTF-16 surrogate pair
  const lastCode = text.charCodeAt(cut - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff && cut > 1) {
    cut -= 1;
  }
  return `${text.slice(0, cut).trimEnd()}…`;
}

function isMeaningfulPreviewLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (/^[`~]{3,}[a-z0-9_+-]*$/i.test(trimmed)) return false;
  if (/^[-*_=\u2500-\u2503]{3,}$/.test(trimmed)) return false;
  if (/^\|?[\s:-]+(?:\|[\s:-]+)+\|?$/.test(trimmed)) return false;
  if (/^[()[\]{}<>.,;:!?/\\|'"`~^*+\-=]+$/.test(trimmed)) return false;
  return true;
}

function stripLightMarkdownPrefix(line: string): string {
  const stripped = line.replace(/^(?:#{1,6}\s+|>\s+|[-*•]\s+|\d+[.)]\s+)/, '').trim();
  return stripped.length > 0 ? stripped : line.trim();
}

function pickMeaningfulLine(raw: unknown, position: 'last' | 'first'): string {
  if (typeof raw !== 'string') return '';
  const lines = raw
    .split(/\r?\n/)
    .map(part => part.trim())
    .filter(Boolean);
  if (lines.length === 0) return '';

  const meaningful = lines.filter(isMeaningfulPreviewLine);
  const pool = meaningful.length > 0 ? meaningful : lines;
  const chosen = position === 'last' ? pool[pool.length - 1] : pool[0];
  return cleanInlineText(stripLightMarkdownPrefix(chosen));
}

/**
 * Format status display label, badge/dot color, and animation pulse flag for EN/VI.
 */
export function formatAgentStatusMeta(status: string, locale: 'en' | 'vi'): AgentStatusMeta {
  const normalized = typeof status === 'string' ? status.trim().toLowerCase() : '';
  const isVi = locale === 'vi';

  switch (normalized) {
    case 'spawning':
      return {
        label: isVi ? 'Đang mở' : 'Spawning',
        color: '#3b82f6',
        pulse: true,
      };
    case 'queued':
    case 'starting':
      return {
        label: isVi ? 'Đang chờ' : 'Queued',
        color: '#3b82f6',
        pulse: true,
      };
    case 'working':
    case 'running':
    case 'active':
      return {
        label: isVi ? 'Đang chạy' : 'Working',
        color: '#22c55e',
        pulse: true,
      };
    case 'waiting':
      return {
        label: isVi ? 'Chờ phản hồi' : 'Waiting',
        color: '#38bdf8',
        pulse: false,
      };
    case 'auth_required':
      return {
        label: isVi ? 'Cần chọn TK' : 'Sign-in needed',
        color: '#f59e0b',
        pulse: true,
      };
    case 'done':
    case 'completed':
    case 'succeeded':
      return {
        label: isVi ? 'Hoàn tất' : 'Done',
        color: '#10b981',
        pulse: false,
      };
    case 'error':
    case 'failed':
      return {
        label: isVi ? 'Lỗi' : 'Error',
        color: '#ef4444',
        pulse: false,
      };
    case 'closed':
    case 'cancelled':
    case 'canceled':
    case 'stopped':
      return {
        label: isVi ? 'Đã đóng' : 'Closed',
        color: '#94a3b8',
        pulse: false,
      };
    default:
      return {
        label: normalized || (isVi ? 'Không rõ' : 'Unknown'),
        color: '#94a3b8',
        pulse: false,
      };
  }
}

/**
 * Extract a concise single-line preview describing what an agent is doing or reported.
 * Precedence:
 *   1. `currentActivity`
 *   2. `livePreview` (last meaningful non-fence/non-divider line)
 *   3. `lastReportSnippet` (first meaningful line)
 *   4. `lastError`
 *   5. `brief` (first meaningful line)
 */
export function extractCompactPreviewLine(agent: Partial<NativeAgentItem>): string {
  if (!agent || typeof agent !== 'object') return '';

  if (typeof agent.currentActivity === 'string') {
    const activity = cleanInlineText(agent.currentActivity);
    if (activity) return truncateSafe(activity);
  }

  const liveLine = pickMeaningfulLine(agent.livePreview, 'last');
  if (liveLine) return truncateSafe(liveLine);

  const reportLine = pickMeaningfulLine(agent.lastReportSnippet, 'first');
  if (reportLine) return truncateSafe(reportLine);

  if (typeof agent.lastError === 'string') {
    const errText = cleanInlineText(agent.lastError);
    if (errText) return truncateSafe(errText);
  }

  const briefLine = pickMeaningfulLine(agent.brief, 'first');
  if (briefLine) return truncateSafe(briefLine);

  return '';
}

export function isNativeAgentActive(status: string): boolean {
  const s = typeof status === 'string' ? status.trim().toLowerCase() : '';
  return (
    s === 'working' ||
    s === 'running' ||
    s === 'active' ||
    s === 'spawning' ||
    s === 'queued' ||
    s === 'starting' ||
    s === 'auth_required' ||
    s === 'waiting'
  );
}

export function formatCompactModelLabel(model?: string, kind: 'chat' | 'cli' = 'chat'): string {
  const raw = typeof model === 'string' ? model.trim() : '';
  if (!raw || raw.toLowerCase() === 'default' || raw.toLowerCase() === 'auto') {
    return kind === 'cli' ? 'cli' : 'Auto';
  }
  const lower = raw.toLowerCase();
  if (lower.includes('thinking')) return 'Thinking';
  if (lower.includes('2.5 pro')) return '2.5 Pro';
  if (lower.includes('2.5 flash')) return 'Flash';
  if (lower.includes('flash')) return 'Flash';
  if (lower === 'claude' || lower.startsWith('claude')) return 'claude';
  if (lower === 'codex' || lower.startsWith('codex')) return 'codex';
  if (lower === 'agy') return 'agy';
  const stripped = raw.replace(/^gemini\s+/i, '').trim();
  return truncateSafe(stripped || raw, 14);
}

function statusSortRank(status: string): number {
  const s = typeof status === 'string' ? status.trim().toLowerCase() : '';
  if (s === 'auth_required') return 0;
  if (s === 'working' || s === 'running' || s === 'active') return 1;
  if (s === 'spawning' || s === 'queued' || s === 'starting') return 2;
  if (s === 'waiting') return 3;
  if (s === 'error' || s === 'failed') return 4;
  if (s === 'done' || s === 'completed' || s === 'succeeded') return 5;
  return 6;
}

export function sortNativeAgents(items: NativeAgentItem[]): NativeAgentItem[] {
  return items.slice().sort((a, b) => {
    const rankDiff = statusSortRank(a.status) - statusSortRank(b.status);
    if (rankDiff !== 0) return rankDiff;
    const aTs = a.updatedAt ?? a.createdAt ?? 0;
    const bTs = b.updatedAt ?? b.createdAt ?? 0;
    if (aTs !== bTs) return bTs - aTs;
    return a.name.localeCompare(b.name);
  });
}

function formatElapsedDuration(createdAt?: number, updatedAt?: number, active = false): string {
  if (!createdAt || !Number.isFinite(createdAt)) return '';
  const endTs = active ? Date.now() : updatedAt && updatedAt >= createdAt ? updatedAt : Date.now();
  const totalSec = Math.max(0, Math.floor((endTs - createdAt) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return `${mins}m ${secs < 10 ? '0' : ''}${secs}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m`;
}

function isOwnHostElement(el: Element | null | undefined): boolean {
  if (!el) return false;
  const id = el.id || '';
  if (
    id === NATIVE_AGENTS_RAIL_HOST_ID ||
    id === NATIVE_AGENT_DRAWER_HOST_ID ||
    id.startsWith('mcp-')
  ) {
    return true;
  }
  try {
    if (typeof el.hasAttribute === 'function' && el.hasAttribute('data-mcp-extension-root')) {
      return true;
    }
  } catch {
    // ignore minimal DOM errors
  }
  return false;
}

function isElementVisuallyAvailable(el: Element): boolean {
  try {
    if (typeof el.hasAttribute === 'function' && el.hasAttribute('hidden')) return false;
    if (typeof el.getAttribute === 'function' && el.getAttribute('aria-hidden') === 'true') return false;
    if (typeof (el as HTMLElement).getBoundingClientRect === 'function') {
      const rect = (el as HTMLElement).getBoundingClientRect();
      if (rect) {
        if (rect.width === 0 && rect.height === 0) return false;
        // Collapsed icon-only navigation rail is too narrow for inline multi-task list
        if (rect.width > 0 && rect.width < 96) return false;
      }
    }
  } catch {
    // Ignore measurement errors on detached/mock elements
  }
  return true;
}

function getNormalizedText(node: Element): string {
  return cleanInlineText(node.textContent || '');
}

function hasExactChildLabel(el: Element, pattern: RegExp): boolean {
  try {
    const children = el.querySelectorAll('span, div, p, label');
    for (let i = 0; i < children.length; i++) {
      const text = getNormalizedText(children[i]);
      if (text && pattern.test(text)) {
        return true;
      }
    }
  } catch {
    // ignore selector error
  }
  return false;
}

function scoreAnchorCandidate(el: Element, site: NativeAgentsSite): number {
  if (isOwnHostElement(el)) return 0;
  if (!isElementVisuallyAvailable(el)) return 0;

  const text = getNormalizedText(el);
  const ariaLabel = typeof el.getAttribute === 'function' ? cleanInlineText(el.getAttribute('aria-label') || '') : '';
  const href = typeof el.getAttribute === 'function' ? (el.getAttribute('href') || '').trim() : '';

  if (site === 'business') {
    if (/^agents$/i.test(text)) return 100;
    if (/^agents$/i.test(ariaLabel)) return 95;
    if (href && /\/agents(?:[/?#]|$)/i.test(href)) return 90;
    if (text.length <= 40 && hasExactChildLabel(el, /^agents$/i)) return 85;
    return 0;
  }

  // Consumer Gemini (`gemini.google.com`)
  if (/^(?:explore\s+gems|gems)$/i.test(text)) return 100;
  if (/^(?:explore\s+gems|gems)$/i.test(ariaLabel)) return 95;
  if (href && /\/gems(?:[/?#]|$)/i.test(href)) return 90;
  if (/^agents$/i.test(text) || /^agents$/i.test(ariaLabel)) return 85;
  if (text.length <= 40 && hasExactChildLabel(el, /^(?:explore\s+gems|gems)$/i)) return 80;
  if (/^recent$/i.test(text) || /^recent$/i.test(ariaLabel)) return 70;
  return 0;
}

function resolveAnchorRowContainer(matchedEl: Element): Element {
  let current: Element = matchedEl;
  for (let depth = 0; depth < 2; depth++) {
    const parent = current.parentNode;
    if (!parent || (parent as Node).nodeType !== ELEMENT_NODE) break;
    const parentEl = parent as Element;
    const tag = (parentEl.tagName || '').toUpperCase();
    if (tag === 'BODY' || tag === 'HTML' || tag === 'NAV' || tag === 'ASIDE' || tag === 'UL' || tag === 'OL') {
      break;
    }
    const role = typeof parentEl.getAttribute === 'function' ? (parentEl.getAttribute('role') || '').toLowerCase() : '';
    const isListItem =
      tag === 'LI' ||
      role === 'listitem' ||
      parentEl.classList?.contains?.('nav-item') ||
      parentEl.classList?.contains?.('menu-item');
    if (isListItem) {
      current = parentEl;
      continue;
    }
    break;
  }
  return current;
}

function isNavHostElement(host: Element | null | undefined): boolean {
  if (!host) return false;
  const tag = (host.tagName || '').toUpperCase();
  if (
    tag === 'NAV' ||
    tag === 'ASIDE' ||
    tag === 'UCS-NAV-PANEL' ||
    tag.includes('NAV') ||
    tag.includes('SIDEBAR') ||
    tag.includes('SIDENAV')
  ) {
    return true;
  }
  const role = typeof host.getAttribute === 'function' ? (host.getAttribute('role') || '').toLowerCase() : '';
  if (role === 'navigation') return true;
  if (
    host.classList?.contains?.('nav-panel') ||
    host.classList?.contains?.('sidebar') ||
    host.classList?.contains?.('sidenav')
  ) {
    return true;
  }
  return false;
}

const BUSINESS_NAV_CONTAINER_SELECTOR =
  'nav, aside, [role="navigation"], ucs-nav-panel, .nav-panel, .sidebar, .sidenav';
const GEMINI_NAV_CONTAINER_SELECTOR =
  'nav, aside, [role="navigation"], mat-sidenav, side-navigation-v2, bard-sidenav, .sidenav, .sidebar, .side-nav';
const ANCHOR_CANDIDATE_SELECTOR =
  'a, button, [role="menuitem"], [role="link"], [role="button"], [role="treeitem"], li, .nav-item, .menu-item, ucs-nav-item, h2, h3';

/**
 * Locate the host page's left navigation `Agents` (or `Gems` / `Recent`) row container
 * without modifying any host nodes.
 */
export function findAgentsNavAnchor(
  site: NativeAgentsSite,
  rootDoc: ParentNode | undefined = typeof document !== 'undefined' ? (document as unknown as ParentNode) : undefined,
  bypassCache = false,
): Element | null {
  if (!rootDoc) return null;

  const navSelector = site === 'business' ? BUSINESS_NAV_CONTAINER_SELECTOR : GEMINI_NAV_CONTAINER_SELECTOR;
  const roots: ParentNode[] =
    site === 'business' ? collectShadowRoots(rootDoc, bypassCache) : [rootDoc];

  let bestEl: Element | null = null;
  let bestScore = 0;

  const inspectContainer = (container: ParentNode): void => {
    let candidates: ArrayLike<Element>;
    try {
      candidates = container.querySelectorAll(ANCHOR_CANDIDATE_SELECTOR);
    } catch {
      return;
    }
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      const score = scoreAnchorCandidate(el, site);
      if (score > bestScore) {
        bestScore = score;
        bestEl = el;
      }
    }
  };

  for (let r = 0; r < roots.length; r++) {
    const root = roots[r];
    if ((root as Node).nodeType === DOCUMENT_FRAGMENT_NODE && 'host' in root) {
      const host = (root as ShadowRoot).host;
      if (isOwnHostElement(host)) continue;
      if (isNavHostElement(host)) {
        inspectContainer(root);
      }
    }

    let navContainers: ArrayLike<Element>;
    try {
      navContainers = root.querySelectorAll(navSelector);
    } catch {
      continue;
    }
    for (let c = 0; c < navContainers.length; c++) {
      const navEl = navContainers[c];
      if (isOwnHostElement(navEl)) continue;
      inspectContainer(navEl);
    }
  }

  return bestEl ? resolveAnchorRowContainer(bestEl) : null;
}

function detectDarkTheme(): boolean {
  if (typeof document !== 'undefined') {
    const body = document.body;
    const html = document.documentElement;
    const checkClass = (el: Element | null | undefined, cls: string): boolean => {
      try {
        return Boolean(el?.classList?.contains?.(cls));
      } catch {
        return false;
      }
    };
    const checkAttr = (el: Element | null | undefined, name: string): string => {
      try {
        return (el?.getAttribute?.(name) || '').trim().toLowerCase();
      } catch {
        return '';
      }
    };

    if (
      checkClass(body, 'dark-theme') ||
      checkClass(body, 'dark') ||
      checkClass(body, 'theme-dark') ||
      checkClass(body, 'dark-mode') ||
      checkClass(html, 'dark-theme') ||
      checkClass(html, 'dark') ||
      checkClass(html, 'theme-dark')
    ) {
      return true;
    }
    if (
      checkClass(body, 'light-theme') ||
      checkClass(body, 'light') ||
      checkClass(body, 'theme-light') ||
      checkClass(html, 'light-theme')
    ) {
      return false;
    }

    const themeAttr =
      checkAttr(body, 'data-theme') ||
      checkAttr(html, 'data-theme') ||
      checkAttr(body, 'data-color-scheme') ||
      checkAttr(html, 'data-color-scheme');
    if (themeAttr.includes('dark')) return true;
    if (themeAttr.includes('light')) return false;
  }

  try {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia('(prefers-color-scheme: dark)').matches;
    }
  } catch {
    // ignore matchMedia error
  }
  return false;
}

function removeNodeSafely(node: Element | null | undefined): void {
  if (!node) return;
  try {
    if (typeof node.remove === 'function') {
      node.remove();
    } else if (node.parentNode && typeof node.parentNode.removeChild === 'function') {
      node.parentNode.removeChild(node);
    }
  } catch {
    // ignore already detached nodes
  }
}

function insertAfterNode(anchor: Element, newNode: Element): boolean {
  const parent = anchor.parentNode;
  if (!parent) return false;
  try {
    const nextSibling = (anchor as Node).nextSibling ?? null;
    if (newNode.parentNode === parent && nextSibling === newNode) {
      return true;
    }
    if (typeof parent.insertBefore === 'function') {
      parent.insertBefore(newNode, nextSibling);
      return true;
    }
    if (typeof parent.appendChild === 'function') {
      parent.appendChild(newNode);
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function clearChildren(node: Node): void {
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) {
    node.setAttribute('class', className);
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

function applyStyleProps(el: Element, styles: Record<string, string>): void {
  const styleObj = (el as HTMLElement).style;
  if (!styleObj) return;
  const entries = Object.entries(styles);
  for (let i = 0; i < entries.length; i++) {
    const [prop, val] = entries[i];
    try {
      (styleObj as any)[prop] = val;
    } catch {
      // ignore unsupported style property on mock element
    }
  }
}

async function sendRuntimeMessage<T = any>(payload: Record<string, unknown>): Promise<T | null> {
  const api = getBrowserApi();
  const send = api?.runtime?.sendMessage;
  if (typeof send !== 'function') return null;
  try {
    const res = await Promise.resolve(send.call(api.runtime, payload));
    return (res as T) ?? null;
  } catch {
    return null;
  }
}

async function readStorageLocal(keys: string[]): Promise<Record<string, unknown>> {
  const api = getBrowserApi();
  const getFn = api?.storage?.local?.get;
  if (typeof getFn !== 'function') return {};
  try {
    const res = await Promise.resolve(getFn.call(api.storage.local, keys));
    return res && typeof res === 'object' ? (res as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function mapChatWorkers(rawWorkers: unknown): NativeAgentItem[] {
  let list: RawSwarmWorker[] = [];
  if (Array.isArray(rawWorkers)) {
    list = rawWorkers as RawSwarmWorker[];
  } else if (rawWorkers && typeof rawWorkers === 'object') {
    list = Object.values(rawWorkers as Record<string, RawSwarmWorker>);
  }

  const out: NativeAgentItem[] = [];
  for (let i = 0; i < list.length; i++) {
    const w = list[i];
    if (!w || typeof w !== 'object') continue;
    const name = asOptionalString(w.name);
    if (!name) continue;
    const model =
      asOptionalString(w.selectedModel) ?? asOptionalString(w.requestedModel) ?? asOptionalString(w.model);
    out.push({
      id: `chat:${name}`,
      kind: 'chat',
      name,
      role: asOptionalString(w.role),
      model,
      status: asOptionalString(w.status) ?? 'working',
      brief: asOptionalString(w.brief),
      livePreview: asOptionalString(w.livePreview),
      currentActivity: asOptionalString(w.currentActivity),
      lastReportSnippet: asOptionalString(w.lastReportSnippet),
      lastError: asOptionalString(w.lastError),
      chatUrl: asOptionalString(w.chatUrl),
      worktreeBranch: asOptionalString(w.worktreeBranch) ?? asOptionalString(w.worktreePath),
      updatedAt: asOptionalTimestamp(w.updatedAt),
      createdAt: asOptionalTimestamp(w.createdAt),
    });
  }
  return out;
}

function mapHubRuns(rawRuns: unknown): NativeAgentItem[] {
  if (!Array.isArray(rawRuns)) return [];
  const out: NativeAgentItem[] = [];
  for (let i = 0; i < rawRuns.length; i++) {
    const r = rawRuns[i] as RawHubRun;
    if (!r || typeof r !== 'object') continue;
    const runId = asOptionalString(r.runId) ?? asOptionalString(r.id);
    if (!runId) continue;
    const name = asOptionalString(r.name) ?? runId;
    const engine = asOptionalString(r.engine);
    const model = engine ?? asOptionalString(r.model) ?? 'cli';
    out.push({
      id: `cli:${runId}`,
      kind: 'cli',
      name,
      role: asOptionalString(r.role) ?? 'cli',
      model,
      status: asOptionalString(r.status) ?? 'running',
      brief: asOptionalString(r.brief) ?? asOptionalString(r.task) ?? asOptionalString(r.prompt),
      livePreview: asOptionalString(r.livePreview) ?? asOptionalString(r.lastLine),
      currentActivity: asOptionalString(r.currentActivity),
      lastReportSnippet: asOptionalString(r.summary),
      lastError: asOptionalString(r.lastError) ?? asOptionalString(r.error),
      worktreeBranch: asOptionalString(r.worktreeBranch) ?? asOptionalString(r.worktreePath),
      updatedAt:
        asOptionalTimestamp(r.updatedAt) ??
        asOptionalTimestamp(r.finishedAt) ??
        asOptionalTimestamp(r.startedAt),
      createdAt: asOptionalTimestamp(r.createdAt) ?? asOptionalTimestamp(r.startedAt),
    });
  }
  return out;
}

function buildRailStylesheet(): string {
  return [
    `:host {`,
    `  display: block;`,
    `  box-sizing: border-box;`,
    `  font-family: 'Google Sans', 'Segoe UI', system-ui, -apple-system, sans-serif;`,
    `  font-size: 12px;`,
    `  line-height: 1.4;`,
    `}`,
    `*, *::before, *::after { box-sizing: border-box; }`,
    `.rail-root {`,
    `  --bg: rgba(248, 250, 252, 0.92);`,
    `  --bg-elevated: #ffffff;`,
    `  --bg-hover: rgba(15, 23, 42, 0.05);`,
    `  --bg-selected: rgba(26, 115, 232, 0.12);`,
    `  --border: rgba(15, 23, 42, 0.10);`,
    `  --border-strong: rgba(15, 23, 42, 0.18);`,
    `  --text: #1f2937;`,
    `  --text-muted: #5f6368;`,
    `  --accent: #1a73e8;`,
    `  --accent-soft: rgba(26, 115, 232, 0.12);`,
    `  --danger: #dc2626;`,
    `  --danger-soft: rgba(220, 38, 38, 0.10);`,
    `  --amber: #b45309;`,
    `  --amber-soft: rgba(245, 158, 11, 0.14);`,
    `  --shadow: 0 8px 24px rgba(15, 23, 42, 0.14);`,
    `  color: var(--text);`,
    `}`,
    `@media (prefers-color-scheme: dark) {`,
    `  .rail-root:not([data-theme="light"]) {`,
    `    --bg: rgba(30, 34, 42, 0.88);`,
    `    --bg-elevated: #232832;`,
    `    --bg-hover: rgba(255, 255, 255, 0.07);`,
    `    --bg-selected: rgba(138, 180, 248, 0.16);`,
    `    --border: rgba(255, 255, 255, 0.10);`,
    `    --border-strong: rgba(255, 255, 255, 0.18);`,
    `    --text: #e8eaed;`,
    `    --text-muted: #9aa0a6;`,
    `    --accent: #8ab4f8;`,
    `    --accent-soft: rgba(138, 180, 248, 0.16);`,
    `    --danger: #f87171;`,
    `    --danger-soft: rgba(248, 113, 113, 0.14);`,
    `    --amber: #fbbf24;`,
    `    --amber-soft: rgba(245, 158, 11, 0.18);`,
    `    --shadow: 0 12px 32px rgba(0, 0, 0, 0.45);`,
    `  }`,
    `}`,
    `.rail-root[data-theme="dark"] {`,
    `  --bg: rgba(30, 34, 42, 0.88);`,
    `  --bg-elevated: #232832;`,
    `  --bg-hover: rgba(255, 255, 255, 0.07);`,
    `  --bg-selected: rgba(138, 180, 248, 0.16);`,
    `  --border: rgba(255, 255, 255, 0.10);`,
    `  --border-strong: rgba(255, 255, 255, 0.18);`,
    `  --text: #e8eaed;`,
    `  --text-muted: #9aa0a6;`,
    `  --accent: #8ab4f8;`,
    `  --accent-soft: rgba(138, 180, 248, 0.16);`,
    `  --danger: #f87171;`,
    `  --danger-soft: rgba(248, 113, 113, 0.14);`,
    `  --amber: #fbbf24;`,
    `  --amber-soft: rgba(245, 158, 11, 0.18);`,
    `  --shadow: 0 12px 32px rgba(0, 0, 0, 0.45);`,
    `}`,
    `.rail-card {`,
    `  margin: 6px 8px 8px 8px;`,
    `  padding: 8px;`,
    `  border-radius: 12px;`,
    `  background: var(--bg);`,
    `  border: 1px solid var(--border);`,
    `  backdrop-filter: blur(10px);`,
    `}`,
    `.rail-header {`,
    `  display: flex;`,
    `  align-items: center;`,
    `  gap: 6px;`,
    `  margin-bottom: 6px;`,
    `}`,
    `.rail-title {`,
    `  font-size: 11.5px;`,
    `  font-weight: 600;`,
    `  letter-spacing: 0.01em;`,
    `  color: var(--text);`,
    `  white-space: nowrap;`,
    `  overflow: hidden;`,
    `  text-overflow: ellipsis;`,
    `  flex: 1;`,
    `  min-width: 0;`,
    `}`,
    `.rail-badge {`,
    `  font-size: 10.5px;`,
    `  font-weight: 600;`,
    `  padding: 1px 6px;`,
    `  border-radius: 999px;`,
    `  background: var(--bg-hover);`,
    `  color: var(--text-muted);`,
    `  flex-shrink: 0;`,
    `}`,
    `.rail-badge.has-active {`,
    `  background: var(--accent-soft);`,
    `  color: var(--accent);`,
    `}`,
    `.icon-btn, .mini-btn {`,
    `  border: 1px solid var(--border);`,
    `  background: transparent;`,
    `  color: var(--text);`,
    `  border-radius: 7px;`,
    `  cursor: pointer;`,
    `  font-family: inherit;`,
    `  font-size: 11px;`,
    `  font-weight: 600;`,
    `  padding: 2px 6px;`,
    `  line-height: 1.3;`,
    `  flex-shrink: 0;`,
    `  transition: background 120ms ease, border-color 120ms ease;`,
    `}`,
    `.icon-btn:hover, .mini-btn:hover { background: var(--bg-hover); border-color: var(--border-strong); }`,
    `.icon-btn { width: 22px; height: 22px; padding: 0; display: inline-flex; align-items: center; justify-content: center; font-size: 14px; }`,
    `.mini-btn.danger { color: var(--danger); border-color: var(--danger-soft); background: var(--danger-soft); }`,
    `.mini-btn.primary { background: var(--accent); color: #0f172a; border-color: transparent; }`,
    `.rail-root[data-theme="light"] .mini-btn.primary { color: #ffffff; }`,
    `.mini-btn:disabled { opacity: 0.55; cursor: not-allowed; }`,
    `.spawn-popover {`,
    `  display: none;`,
    `  margin: 6px 0 8px 0;`,
    `  padding: 8px;`,
    `  border-radius: 10px;`,
    `  background: var(--bg-elevated);`,
    `  border: 1px solid var(--border-strong);`,
    `}`,
    `.spawn-popover.is-open { display: block; }`,
    `.spawn-textarea {`,
    `  width: 100%;`,
    `  min-height: 46px;`,
    `  max-height: 110px;`,
    `  resize: vertical;`,
    `  padding: 6px 8px;`,
    `  border-radius: 8px;`,
    `  border: 1px solid var(--border);`,
    `  background: var(--bg);`,
    `  color: var(--text);`,
    `  font-family: inherit;`,
    `  font-size: 11.5px;`,
    `  outline: none;`,
    `}`,
    `.spawn-textarea:focus { border-color: var(--accent); }`,
    `.spawn-controls {`,
    `  display: flex;`,
    `  gap: 6px;`,
    `  margin-top: 6px;`,
    `}`,
    `.spawn-select {`,
    `  flex: 1;`,
    `  min-width: 0;`,
    `  padding: 4px 6px;`,
    `  border-radius: 7px;`,
    `  border: 1px solid var(--border);`,
    `  background: var(--bg);`,
    `  color: var(--text);`,
    `  font-family: inherit;`,
    `  font-size: 11px;`,
    `}`,
    `.spawn-select.count { flex: 0 0 58px; }`,
    `.spawn-actions {`,
    `  display: flex;`,
    `  justify-content: flex-end;`,
    `  gap: 6px;`,
    `  margin-top: 7px;`,
    `}`,
    `.rail-feedback {`,
    `  display: none;`,
    `  font-size: 11px;`,
    `  padding: 4px 7px;`,
    `  border-radius: 7px;`,
    `  margin-bottom: 6px;`,
    `}`,
    `.rail-feedback.is-visible { display: block; }`,
    `.rail-feedback.is-ok { background: var(--accent-soft); color: var(--accent); }`,
    `.rail-feedback.is-error { background: var(--danger-soft); color: var(--danger); }`,
    `.agent-list {`,
    `  display: flex;`,
    `  flex-direction: column;`,
    `  gap: 4px;`,
    `  max-height: 240px;`,
    `  overflow-y: auto;`,
    `}`,
    `.agent-empty {`,
    `  font-size: 11px;`,
    `  color: var(--text-muted);`,
    `  padding: 6px 4px;`,
    `}`,
    `.agent-row {`,
    `  width: 100%;`,
    `  text-align: left;`,
    `  border: 1px solid transparent;`,
    `  background: transparent;`,
    `  color: inherit;`,
    `  border-radius: 9px;`,
    `  padding: 6px 7px;`,
    `  cursor: pointer;`,
    `  display: flex;`,
    `  flex-direction: column;`,
    `  gap: 2px;`,
    `  font-family: inherit;`,
    `  transition: background 110ms ease, border-color 110ms ease;`,
    `}`,
    `.agent-row:hover { background: var(--bg-hover); border-color: var(--border); }`,
    `.agent-row.is-selected { background: var(--bg-selected); border-color: var(--accent); }`,
    `.agent-row-top {`,
    `  display: flex;`,
    `  align-items: center;`,
    `  gap: 6px;`,
    `  min-width: 0;`,
    `}`,
    `.status-dot {`,
    `  width: 7px;`,
    `  height: 7px;`,
    `  border-radius: 999px;`,
    `  flex-shrink: 0;`,
    `}`,
    `.status-dot.is-pulse {`,
    `  animation: mcpPulse 1.5s ease-in-out infinite;`,
    `}`,
    `@keyframes mcpPulse {`,
    `  0%, 100% { opacity: 1; transform: scale(1); }`,
    `  50% { opacity: 0.45; transform: scale(0.84); }`,
    `}`,
    `.agent-name {`,
    `  font-size: 11.5px;`,
    `  font-weight: 600;`,
    `  color: var(--text);`,
    `  white-space: nowrap;`,
    `  overflow: hidden;`,
    `  text-overflow: ellipsis;`,
    `  flex: 1;`,
    `  min-width: 0;`,
    `}`,
    `.model-pill {`,
    `  font-size: 10px;`,
    `  font-weight: 500;`,
    `  padding: 1px 5px;`,
    `  border-radius: 5px;`,
    `  background: var(--bg-hover);`,
    `  color: var(--text-muted);`,
    `  border: 1px solid var(--border);`,
    `  flex-shrink: 0;`,
    `}`,
    `.auth-pill {`,
    `  font-size: 10px;`,
    `  font-weight: 600;`,
    `  padding: 1px 5px;`,
    `  border-radius: 5px;`,
    `  background: var(--amber-soft);`,
    `  color: var(--amber);`,
    `  flex-shrink: 0;`,
    `}`,
    `.agent-preview {`,
    `  font-size: 11px;`,
    `  color: var(--text-muted);`,
    `  white-space: nowrap;`,
    `  overflow: hidden;`,
    `  text-overflow: ellipsis;`,
    `  padding-left: 13px;`,
    `}`,
    /* Docked fallback mode when left sidebar is collapsed */
    `.dock-wrap {`,
    `  position: fixed;`,
    `  left: 14px;`,
    `  bottom: 72px;`,
    `  z-index: 2147483600;`,
    `  display: flex;`,
    `  flex-direction: column;`,
    `  align-items: flex-start;`,
    `  gap: 8px;`,
    `}`,
    `.dock-pill {`,
    `  display: inline-flex;`,
    `  align-items: center;`,
    `  gap: 7px;`,
    `  padding: 7px 12px;`,
    `  border-radius: 999px;`,
    `  background: var(--bg-elevated);`,
    `  color: var(--text);`,
    `  border: 1px solid var(--border-strong);`,
    `  box-shadow: var(--shadow);`,
    `  cursor: pointer;`,
    `  font-family: inherit;`,
    `  font-size: 12px;`,
    `  font-weight: 600;`,
    `}`,
    `.dock-panel {`,
    `  width: 280px;`,
    `  box-shadow: var(--shadow);`,
    `}`,
  ].join('\n');
}

function buildDrawerStylesheet(): string {
  return [
    `:host {`,
    `  all: initial;`,
    `  font-family: 'Google Sans', 'Segoe UI', system-ui, -apple-system, sans-serif;`,
    `  font-size: 12.5px;`,
    `  line-height: 1.45;`,
    `}`,
    `*, *::before, *::after { box-sizing: border-box; }`,
    `.drawer-backdrop {`,
    `  position: fixed;`,
    `  inset: 0;`,
    `  pointer-events: none;`,
    `  z-index: 2147483610;`,
    `  display: flex;`,
    `  justify-content: flex-end;`,
    `  padding: 14px 16px;`,
    `}`,
    `.drawer-panel {`,
    `  --bg: #ffffff;`,
    `  --bg-subtle: #f8fafc;`,
    `  --bg-code: #0f172a;`,
    `  --code-text: #e2e8f0;`,
    `  --border: rgba(15, 23, 42, 0.12);`,
    `  --border-strong: rgba(15, 23, 42, 0.20);`,
    `  --text: #111827;`,
    `  --text-muted: #5f6368;`,
    `  --accent: #1a73e8;`,
    `  --accent-soft: rgba(26, 115, 232, 0.12);`,
    `  --danger: #dc2626;`,
    `  --danger-soft: rgba(220, 38, 38, 0.10);`,
    `  --amber-bg: rgba(245, 158, 11, 0.14);`,
    `  --amber-border: rgba(245, 158, 11, 0.45);`,
    `  --amber-text: #92400e;`,
    `  --shadow: 0 20px 50px rgba(15, 23, 42, 0.24);`,
    `  pointer-events: auto;`,
    `  width: min(460px, calc(100vw - 32px));`,
    `  height: 100%;`,
    `  display: flex;`,
    `  flex-direction: column;`,
    `  border-radius: 16px;`,
    `  background: var(--bg);`,
    `  color: var(--text);`,
    `  border: 1px solid var(--border);`,
    `  box-shadow: var(--shadow);`,
    `  overflow: hidden;`,
    `}`,
    `@media (prefers-color-scheme: dark) {`,
    `  .drawer-panel:not([data-theme="light"]) {`,
    `    --bg: #1a1e26;`,
    `    --bg-subtle: #222732;`,
    `    --bg-code: #11141a;`,
    `    --code-text: #e5e7eb;`,
    `    --border: rgba(255, 255, 255, 0.10);`,
    `    --border-strong: rgba(255, 255, 255, 0.20);`,
    `    --text: #e8eaed;`,
    `    --text-muted: #9aa0a6;`,
    `    --accent: #8ab4f8;`,
    `    --accent-soft: rgba(138, 180, 248, 0.16);`,
    `    --danger: #f87171;`,
    `    --danger-soft: rgba(248, 113, 113, 0.14);`,
    `    --amber-bg: rgba(245, 158, 11, 0.16);`,
    `    --amber-border: rgba(245, 158, 11, 0.48);`,
    `    --amber-text: #fcd34d;`,
    `    --shadow: 0 24px 60px rgba(0, 0, 0, 0.55);`,
    `  }`,
    `}`,
    `.drawer-panel[data-theme="dark"] {`,
    `  --bg: #1a1e26;`,
    `  --bg-subtle: #222732;`,
    `  --bg-code: #11141a;`,
    `  --code-text: #e5e7eb;`,
    `  --border: rgba(255, 255, 255, 0.10);`,
    `  --border-strong: rgba(255, 255, 255, 0.20);`,
    `  --text: #e8eaed;`,
    `  --text-muted: #9aa0a6;`,
    `  --accent: #8ab4f8;`,
    `  --accent-soft: rgba(138, 180, 248, 0.16);`,
    `  --danger: #f87171;`,
    `  --danger-soft: rgba(248, 113, 113, 0.14);`,
    `  --amber-bg: rgba(245, 158, 11, 0.16);`,
    `  --amber-border: rgba(245, 158, 11, 0.48);`,
    `  --amber-text: #fcd34d;`,
    `  --shadow: 0 24px 60px rgba(0, 0, 0, 0.55);`,
    `}`,
    `.drawer-header {`,
    `  padding: 12px 14px;`,
    `  border-bottom: 1px solid var(--border);`,
    `  background: var(--bg-subtle);`,
    `  display: flex;`,
    `  flex-direction: column;`,
    `  gap: 8px;`,
    `}`,
    `.drawer-title-row {`,
    `  display: flex;`,
    `  align-items: center;`,
    `  gap: 8px;`,
    `}`,
    `.drawer-title {`,
    `  font-size: 14px;`,
    `  font-weight: 700;`,
    `  color: var(--text);`,
    `  flex: 1;`,
    `  min-width: 0;`,
    `  overflow: hidden;`,
    `  text-overflow: ellipsis;`,
    `  white-space: nowrap;`,
    `}`,
    `.drawer-close {`,
    `  width: 26px;`,
    `  height: 26px;`,
    `  border-radius: 8px;`,
    `  border: 1px solid var(--border);`,
    `  background: transparent;`,
    `  color: var(--text);`,
    `  cursor: pointer;`,
    `  font-size: 16px;`,
    `  line-height: 1;`,
    `}`,
    `.drawer-meta-row {`,
    `  display: flex;`,
    `  flex-wrap: wrap;`,
    `  align-items: center;`,
    `  gap: 6px;`,
    `}`,
    `.pill {`,
    `  display: inline-flex;`,
    `  align-items: center;`,
    `  gap: 5px;`,
    `  font-size: 11px;`,
    `  font-weight: 600;`,
    `  padding: 2px 8px;`,
    `  border-radius: 999px;`,
    `  border: 1px solid var(--border);`,
    `  background: var(--bg);`,
    `  color: var(--text-muted);`,
    `}`,
    `.status-dot {`,
    `  width: 7px;`,
    `  height: 7px;`,
    `  border-radius: 999px;`,
    `  display: inline-block;`,
    `}`,
    `.status-dot.is-pulse { animation: mcpDrawerPulse 1.5s ease-in-out infinite; }`,
    `@keyframes mcpDrawerPulse {`,
    `  0%, 100% { opacity: 1; transform: scale(1); }`,
    `  50% { opacity: 0.45; transform: scale(0.84); }`,
    `}`,
    `.drawer-actions {`,
    `  display: flex;`,
    `  flex-wrap: wrap;`,
    `  gap: 6px;`,
    `}`,
    `.btn {`,
    `  border: 1px solid var(--border);`,
    `  background: var(--bg);`,
    `  color: var(--text);`,
    `  border-radius: 8px;`,
    `  padding: 5px 10px;`,
    `  font-family: inherit;`,
    `  font-size: 11.5px;`,
    `  font-weight: 600;`,
    `  cursor: pointer;`,
    `}`,
    `.btn.primary { background: var(--accent); color: #0f172a; border-color: transparent; }`,
    `.drawer-panel[data-theme="light"] .btn.primary { color: #ffffff; }`,
    `.btn.danger { color: var(--danger); background: var(--danger-soft); border-color: transparent; }`,
    `.btn.amber { background: #f59e0b; color: #111827; border-color: transparent; }`,
    `.btn:disabled { opacity: 0.55; cursor: not-allowed; }`,
    `.drawer-body {`,
    `  flex: 1;`,
    `  min-height: 0;`,
    `  display: flex;`,
    `  flex-direction: column;`,
    `  gap: 10px;`,
    `  padding: 12px 14px;`,
    `  overflow: hidden;`,
    `}`,
    `.auth-callout {`,
    `  display: none;`,
    `  padding: 10px 12px;`,
    `  border-radius: 10px;`,
    `  background: var(--amber-bg);`,
    `  border: 1px solid var(--amber-border);`,
    `  color: var(--amber-text);`,
    `  gap: 6px;`,
    `  flex-direction: column;`,
    `}`,
    `.auth-callout.is-visible { display: flex; }`,
    `.auth-callout-title { font-weight: 700; font-size: 12px; }`,
    `.auth-callout-body { font-size: 11.5px; line-height: 1.4; }`,
    `.brief-box {`,
    `  border: 1px solid var(--border);`,
    `  border-radius: 10px;`,
    `  background: var(--bg-subtle);`,
    `  padding: 7px 10px;`,
    `}`,
    `.brief-box summary {`,
    `  cursor: pointer;`,
    `  font-size: 11.5px;`,
    `  font-weight: 600;`,
    `  color: var(--text-muted);`,
    `}`,
    `.brief-text {`,
    `  margin: 6px 0 0 0;`,
    `  white-space: pre-wrap;`,
    `  word-break: break-word;`,
    `  font-size: 11.5px;`,
    `  max-height: 110px;`,
    `  overflow-y: auto;`,
    `  color: var(--text);`,
    `}`,
    `.stream-wrap {`,
    `  flex: 1;`,
    `  min-height: 120px;`,
    `  display: flex;`,
    `  flex-direction: column;`,
    `  border: 1px solid var(--border);`,
    `  border-radius: 10px;`,
    `  overflow: hidden;`,
    `}`,
    `.stream-bar {`,
    `  display: flex;`,
    `  align-items: center;`,
    `  justify-content: space-between;`,
    `  gap: 8px;`,
    `  padding: 6px 10px;`,
    `  background: var(--bg-subtle);`,
    `  border-bottom: 1px solid var(--border);`,
    `  font-size: 11px;`,
    `  color: var(--text-muted);`,
    `}`,
    `.stream-activity {`,
    `  overflow: hidden;`,
    `  text-overflow: ellipsis;`,
    `  white-space: nowrap;`,
    `  font-weight: 500;`,
    `}`,
    `.stream-pre {`,
    `  margin: 0;`,
    `  flex: 1;`,
    `  min-height: 0;`,
    `  overflow: auto;`,
    `  padding: 10px 12px;`,
    `  background: var(--bg-code);`,
    `  color: var(--code-text);`,
    `  font-family: ui-monospace, 'Cascadia Code', Consolas, monospace;`,
    `  font-size: 11.5px;`,
    `  line-height: 1.5;`,
    `  white-space: pre-wrap;`,
    `  word-break: break-word;`,
    `}`,
    `.drawer-footer {`,
    `  display: none;`,
    `  padding: 10px 14px;`,
    `  border-top: 1px solid var(--border);`,
    `  background: var(--bg-subtle);`,
    `  flex-direction: column;`,
    `  gap: 6px;`,
    `}`,
    `.drawer-footer.is-visible { display: flex; }`,
    `.followup-form {`,
    `  display: flex;`,
    `  gap: 6px;`,
    `}`,
    `.followup-input {`,
    `  flex: 1;`,
    `  min-width: 0;`,
    `  padding: 7px 10px;`,
    `  border-radius: 8px;`,
    `  border: 1px solid var(--border-strong);`,
    `  background: var(--bg);`,
    `  color: var(--text);`,
    `  font-family: inherit;`,
    `  font-size: 12px;`,
    `  outline: none;`,
    `}`,
    `.followup-input:focus { border-color: var(--accent); }`,
    `.followup-feedback {`,
    `  display: none;`,
    `  font-size: 11px;`,
    `}`,
    `.followup-feedback.is-visible { display: block; }`,
    `.followup-feedback.is-ok { color: var(--accent); }`,
    `.followup-feedback.is-error { color: var(--danger); }`,
  ].join('\n');
}

interface RailDomRefs {
  host: HTMLDivElement;
  shadow: ShadowRoot;
  root: HTMLDivElement;
  dockWrap: HTMLDivElement;
  dockPill: HTMLButtonElement;
  dockDot: HTMLSpanElement;
  dockLabel: HTMLSpanElement;
  card: HTMLDivElement;
  titleEl: HTMLSpanElement;
  countBadge: HTMLSpanElement;
  spawnToggleBtn: HTMLButtonElement;
  stopAllBtn: HTMLButtonElement;
  feedbackEl: HTMLDivElement;
  spawnPopover: HTMLDivElement;
  spawnTextarea: HTMLTextAreaElement;
  spawnCountSelect: HTMLSelectElement;
  spawnModelSelect: HTMLSelectElement;
  spawnCancelBtn: HTMLButtonElement;
  spawnLaunchBtn: HTMLButtonElement;
  listEl: HTMLDivElement;
}

interface DrawerDomRefs {
  host: HTMLDivElement;
  shadow: ShadowRoot;
  panel: HTMLDivElement;
  titleEl: HTMLSpanElement;
  closeBtn: HTMLButtonElement;
  statusPill: HTMLSpanElement;
  statusDot: HTMLSpanElement;
  statusText: HTMLSpanElement;
  kindPill: HTMLSpanElement;
  rolePill: HTMLSpanElement;
  modelPill: HTMLSpanElement;
  elapsedPill: HTMLSpanElement;
  openChatBtn: HTMLButtonElement;
  stopBtn: HTMLButtonElement;
  authCallout: HTMLDivElement;
  authTitle: HTMLDivElement;
  authBody: HTMLDivElement;
  authFocusBtn: HTMLButtonElement;
  briefDetails: HTMLDetailsElement;
  briefSummary: HTMLElement;
  briefText: HTMLDivElement;
  streamTitle: HTMLSpanElement;
  streamActivity: HTMLSpanElement;
  streamPre: HTMLPreElement;
  footer: HTMLDivElement;
  followupForm: HTMLFormElement;
  followupInput: HTMLInputElement;
  followupSendBtn: HTMLButtonElement;
  followupFeedback: HTMLDivElement;
}

/**
 * Controls the Native Multi-Task Agents Rail under Gemini's `Agents` left-nav item
 * and the Click-to-Inspect Live Chat Drawer.
 */
export class NativeAgentsRailController {
  private site: NativeAgentsSite | null = null;
  private started = false;
  private startGeneration = 0;

  private locale: NativeAgentsLocale = 'en';
  private maxWorkers = 8;
  private windowMode = 'background-pool';
  private chatAgents: NativeAgentItem[] = [];
  private cliAgents: NativeAgentItem[] = [];
  private mergedAgents: NativeAgentItem[] = [];

  private mountMode: 'none' | 'inline' | 'docked' = 'none';
  private dockExpanded = false;
  private spawnOpen = false;
  private spawning = false;
  private stoppingAll = false;
  private railFeedback: { tone: 'ok' | 'error'; text: string } | null = null;

  private selectedAgentId: string | null = null;
  private cliLogCache = new Map<string, { text: string; loading: boolean; error?: string }>();
  private lastStreamTextByAgent = new Map<string, string>();
  private followupSending = false;
  private followupFeedback: { tone: 'ok' | 'error'; text: string } | null = null;

  private railRefs: RailDomRefs | null = null;
  private drawerRefs: DrawerDomRefs | null = null;

  private shadowObserver: DeepShadowObserverHandle | null = null;
  private lightObserver: MutationObserver | null = null;
  private reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  private railPollTimer: ReturnType<typeof setInterval> | null = null;
  private railPollIntervalMs = 0;
  private drawerRefreshTimer: ReturnType<typeof setInterval> | null = null;

  private storageListener: ((changes: Record<string, StorageChangeRecord>, areaName: string) => void) | null = null;
  private visibilityListener: (() => void) | null = null;
  private keydownListener: ((event: KeyboardEvent) => void) | null = null;

  start(site: NativeAgentsSite): void {
    if (this.started && this.site === site) {
      this.reconcileMount(false);
      void this.refreshState();
      return;
    }
    if (this.started) {
      this.stop();
    }

    this.site = site;
    this.started = true;
    this.startGeneration += 1;

    this.attachStorageListener();
    this.attachVisibilityListener();
    this.attachKeydownListener();
    this.attachDomObserver(site);

    void this.loadInitialSettings();
    this.reconcileMount(true);
    this.syncRailPollTimer();
    void this.refreshState();
  }

  stop(): void {
    this.started = false;
    this.site = null;
    this.startGeneration += 1;

    if (this.reconcileTimer !== null) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.railPollTimer !== null) {
      clearInterval(this.railPollTimer);
      this.railPollTimer = null;
      this.railPollIntervalMs = 0;
    }
    this.stopDrawerRefreshTimer();

    if (this.shadowObserver) {
      try {
        this.shadowObserver.disconnect();
      } catch {
        // ignore disconnect failure
      }
      this.shadowObserver = null;
    }
    if (this.lightObserver) {
      try {
        this.lightObserver.disconnect();
      } catch {
        // ignore disconnect failure
      }
      this.lightObserver = null;
    }

    this.detachStorageListener();
    this.detachVisibilityListener();
    this.detachKeydownListener();

    this.closeDrawer();

    if (this.railRefs) {
      removeNodeSafely(this.railRefs.host);
      this.railRefs = null;
    }
    if (typeof document !== 'undefined') {
      try {
        removeNodeSafely(document.getElementById(NATIVE_AGENTS_RAIL_HOST_ID));
        removeNodeSafely(document.getElementById(NATIVE_AGENT_DRAWER_HOST_ID));
      } catch {
        // ignore minimal DOM errors
      }
    }

    this.mountMode = 'none';
    this.dockExpanded = false;
    this.spawnOpen = false;
    this.railFeedback = null;
    this.followupFeedback = null;
    this.cliLogCache.clear();
    this.lastStreamTextByAgent.clear();
  }

  openDrawer(agentId: string): void {
    if (!agentId || typeof document === 'undefined') return;
    const matched = this.findAgentByIdOrName(agentId);
    const resolvedId = matched ? matched.id : agentId;
    const switchedAgent = this.selectedAgentId !== resolvedId;
    this.selectedAgentId = resolvedId;
    if (switchedAgent) {
      this.followupFeedback = null;
    }

    this.ensureDrawerMounted();
    this.renderDrawer(true);
    this.renderRailContent();
    this.syncDrawerRefreshTimer();

    void this.refreshState().then(() => {
      if (this.selectedAgentId === resolvedId) {
        const current = this.findAgentByIdOrName(resolvedId);
        if (current?.kind === 'cli') {
          void this.fetchCliLogsForAgent(current);
        }
      }
    });

    if (matched?.kind === 'cli') {
      void this.fetchCliLogsForAgent(matched);
    }
  }

  closeDrawer(): void {
    this.selectedAgentId = null;
    this.followupFeedback = null;
    this.followupSending = false;
    this.stopDrawerRefreshTimer();

    if (this.drawerRefs) {
      removeNodeSafely(this.drawerRefs.host);
      this.drawerRefs = null;
    }
    if (this.started && this.railRefs) {
      this.renderRailContent();
    }
  }

  private findAgentByIdOrName(idOrName: string): NativeAgentItem | null {
    for (let i = 0; i < this.mergedAgents.length; i++) {
      const item = this.mergedAgents[i];
      if (item.id === idOrName || item.name === idOrName) {
        return item;
      }
    }
    return null;
  }

  private isDocumentHidden(): boolean {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden';
  }

  private getActiveAgentCount(): number {
    let count = 0;
    for (let i = 0; i < this.mergedAgents.length; i++) {
      if (isNativeAgentActive(this.mergedAgents[i].status)) {
        count += 1;
      }
    }
    return count;
  }

  private async loadInitialSettings(): Promise<void> {
    const gen = this.startGeneration;
    const stored = await readStorageLocal([
      UI_LANGUAGE_STORAGE_KEY,
      SWARM_WINDOW_MODE_STORAGE_KEY,
      SWARM_STORAGE_KEY,
    ]);
    if (!this.started || this.startGeneration !== gen) return;

    if (stored[UI_LANGUAGE_STORAGE_KEY] !== undefined) {
      this.locale = normalizeLocale(stored[UI_LANGUAGE_STORAGE_KEY]);
    }
    if (typeof stored[SWARM_WINDOW_MODE_STORAGE_KEY] === 'string' && stored[SWARM_WINDOW_MODE_STORAGE_KEY]) {
      this.windowMode = stored[SWARM_WINDOW_MODE_STORAGE_KEY] as string;
    }
    const rawSwarm = stored[SWARM_STORAGE_KEY] as { workers?: unknown } | undefined;
    if (rawSwarm && typeof rawSwarm === 'object' && rawSwarm.workers && this.chatAgents.length === 0) {
      this.chatAgents = mapChatWorkers(rawSwarm.workers);
      this.rebuildMergedAgents();
    }
    this.reconcileMount(false);
    this.renderRailContent();
    if (this.selectedAgentId) {
      this.renderDrawer(false);
    }
  }

  private attachStorageListener(): void {
    const api = getBrowserApi();
    const onChanged = api?.storage?.onChanged;
    if (!onChanged || typeof onChanged.addListener !== 'function') return;

    this.storageListener = (changes, areaName) => {
      if (!this.started) return;
      if (areaName && areaName !== 'local') return;
      if (!changes || typeof changes !== 'object') return;

      let needsRender = false;
      if (Object.prototype.hasOwnProperty.call(changes, UI_LANGUAGE_STORAGE_KEY)) {
        const nextLocale = normalizeLocale(changes[UI_LANGUAGE_STORAGE_KEY]?.newValue);
        if (nextLocale !== this.locale) {
          this.locale = nextLocale;
          needsRender = true;
        }
      }

      if (Object.prototype.hasOwnProperty.call(changes, SWARM_WINDOW_MODE_STORAGE_KEY)) {
        const nextMode = changes[SWARM_WINDOW_MODE_STORAGE_KEY]?.newValue;
        if (typeof nextMode === 'string' && nextMode.trim()) {
          this.windowMode = nextMode.trim();
        }
      }

      if (Object.prototype.hasOwnProperty.call(changes, SWARM_STORAGE_KEY)) {
        const nextVal = changes[SWARM_STORAGE_KEY]?.newValue as { workers?: unknown } | undefined;
        if (nextVal && typeof nextVal === 'object' && nextVal.workers) {
          this.chatAgents = mapChatWorkers(nextVal.workers);
          this.rebuildMergedAgents();
          this.reconcileMount(false);
          this.syncRailPollTimer();
          needsRender = true;
        }
        if (!this.isDocumentHidden()) {
          void this.refreshState();
        }
      }

      if (needsRender) {
        this.renderRailContent();
        if (this.selectedAgentId) {
          this.renderDrawer(false);
        }
      }
    };

    try {
      onChanged.addListener(this.storageListener);
    } catch {
      this.storageListener = null;
    }
  }

  private detachStorageListener(): void {
    if (!this.storageListener) return;
    const listener = this.storageListener;
    this.storageListener = null;
    try {
      getBrowserApi()?.storage?.onChanged?.removeListener?.(listener);
    } catch {
      // ignore teardown failure
    }
  }

  private attachVisibilityListener(): void {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    this.visibilityListener = () => {
      if (!this.started) return;
      if (this.isDocumentHidden()) {
        this.stopDrawerRefreshTimer();
        if (this.railPollTimer !== null) {
          clearInterval(this.railPollTimer);
          this.railPollTimer = null;
          this.railPollIntervalMs = 0;
        }
        return;
      }
      this.syncRailPollTimer();
      this.syncDrawerRefreshTimer();
      this.reconcileMount(false);
      void this.refreshState();
    };
    document.addEventListener('visibilitychange', this.visibilityListener);
  }

  private detachVisibilityListener(): void {
    if (!this.visibilityListener || typeof document === 'undefined') return;
    try {
      document.removeEventListener('visibilitychange', this.visibilityListener);
    } catch {
      // ignore teardown error
    }
    this.visibilityListener = null;
  }

  private attachKeydownListener(): void {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    this.keydownListener = (event: KeyboardEvent) => {
      if (!this.started || !this.selectedAgentId) return;
      if (event.key === 'Escape') {
        this.closeDrawer();
      }
    };
    document.addEventListener('keydown', this.keydownListener);
  }

  private detachKeydownListener(): void {
    if (!this.keydownListener || typeof document === 'undefined') return;
    try {
      document.removeEventListener('keydown', this.keydownListener);
    } catch {
      // ignore teardown error
    }
    this.keydownListener = null;
  }

  private attachDomObserver(site: NativeAgentsSite): void {
    if (typeof document === 'undefined') return;

    const isRelevant = (mutations: MutationRecord[]): boolean => {
      if (mutations.length === 0) return true;
      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        if (m.type !== 'childList') continue;
        for (let j = 0; j < m.addedNodes.length; j++) {
          const n = m.addedNodes[j];
          if (n.nodeType === ELEMENT_NODE && !isOwnHostElement(n as Element)) {
            return true;
          }
        }
        for (let j = 0; j < m.removedNodes.length; j++) {
          const n = m.removedNodes[j];
          if (n.nodeType === ELEMENT_NODE) {
            const id = (n as Element).id || '';
            if (id === NATIVE_AGENTS_RAIL_HOST_ID || !isOwnHostElement(n as Element)) {
              return true;
            }
          }
        }
      }
      return false;
    };

    if (site === 'business') {
      const observeRoot: Node = document.documentElement ?? document.body ?? document;
      this.shadowObserver = createDeepShadowObserver(
        mutations => {
          if (!this.started || !isRelevant(mutations)) return;
          this.scheduleReconcile();
        },
        observeRoot,
        { childList: true, subtree: true },
      );
      return;
    }

    if (typeof MutationObserver !== 'undefined') {
      const observeTarget = document.body ?? document.documentElement;
      if (!observeTarget) return;
      this.lightObserver = new MutationObserver(mutations => {
        if (!this.started || !isRelevant(mutations)) return;
        this.scheduleReconcile();
      });
      try {
        this.lightObserver.observe(observeTarget, { childList: true, subtree: true });
      } catch {
        this.lightObserver = null;
      }
    }
  }

  private scheduleReconcile(): void {
    if (!this.started) return;
    if (this.reconcileTimer !== null) {
      clearTimeout(this.reconcileTimer);
    }
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      if (!this.started) return;
      this.reconcileMount(true);
    }, RAIL_RECONCILE_DEBOUNCE_MS);
  }

  private syncRailPollTimer(): void {
    if (!this.started || this.isDocumentHidden()) {
      if (this.railPollTimer !== null) {
        clearInterval(this.railPollTimer);
        this.railPollTimer = null;
        this.railPollIntervalMs = 0;
      }
      return;
    }
    const desiredMs =
      this.getActiveAgentCount() > 0 ? RAIL_ACTIVE_POLL_INTERVAL_MS : RAIL_IDLE_POLL_INTERVAL_MS;
    if (this.railPollTimer !== null && this.railPollIntervalMs === desiredMs) {
      return;
    }
    if (this.railPollTimer !== null) {
      clearInterval(this.railPollTimer);
    }
    this.railPollIntervalMs = desiredMs;
    this.railPollTimer = setInterval(() => {
      if (!this.started || this.isDocumentHidden()) return;
      void this.refreshState();
    }, desiredMs);
  }

  private syncDrawerRefreshTimer(): void {
    if (!this.started || !this.selectedAgentId || this.isDocumentHidden()) {
      this.stopDrawerRefreshTimer();
      return;
    }
    if (this.drawerRefreshTimer !== null) return;
    this.drawerRefreshTimer = setInterval(() => {
      if (!this.started || !this.selectedAgentId || this.isDocumentHidden()) {
        this.stopDrawerRefreshTimer();
        return;
      }
      void this.refreshDrawerLiveTick();
    }, DRAWER_REFRESH_INTERVAL_MS);
  }

  private stopDrawerRefreshTimer(): void {
    if (this.drawerRefreshTimer !== null) {
      clearInterval(this.drawerRefreshTimer);
      this.drawerRefreshTimer = null;
    }
  }

  private rebuildMergedAgents(): void {
    this.mergedAgents = sortNativeAgents([...this.chatAgents, ...this.cliAgents]);
  }

  private async refreshState(): Promise<void> {
    if (!this.started) return;
    const gen = this.startGeneration;

    const [chatRes, hubRes] = await Promise.all([
      sendRuntimeMessage<any>({ type: 'mcp:get-swarm-dashboard-state' }),
      sendRuntimeMessage<any>({ type: 'mcp:swarm-hub-agents' }),
    ]);

    if (!this.started || this.startGeneration !== gen) return;

    let effectiveChatRes = chatRes;
    if (!effectiveChatRes || effectiveChatRes.ok === false) {
      const fallback = await sendRuntimeMessage<any>({ type: 'mcp:swarm-get-state' });
      if (!this.started || this.startGeneration !== gen) return;
      if (fallback && fallback.ok !== false) {
        effectiveChatRes = fallback;
      }
    }

    if (effectiveChatRes && effectiveChatRes.ok !== false) {
      const data =
        effectiveChatRes.data && typeof effectiveChatRes.data === 'object'
          ? effectiveChatRes.data
          : effectiveChatRes;
      if (typeof data.maxWorkers === 'number' && Number.isFinite(data.maxWorkers) && data.maxWorkers > 0) {
        this.maxWorkers = Math.floor(data.maxWorkers);
      }
      if (typeof data.windowMode === 'string' && data.windowMode.trim()) {
        this.windowMode = data.windowMode.trim();
      }
      if (data.workers !== undefined) {
        this.chatAgents = mapChatWorkers(data.workers);
      }
    }

    if (hubRes && hubRes.ok !== false) {
      const hubData = hubRes.data && typeof hubRes.data === 'object' ? hubRes.data : hubRes;
      if (Array.isArray(hubData.runs)) {
        this.cliAgents = mapHubRuns(hubData.runs);
      }
    }

    this.rebuildMergedAgents();
    this.reconcileMount(false);
    this.renderRailContent();
    this.syncRailPollTimer();

    if (this.selectedAgentId) {
      this.renderDrawer(false);
    }
  }

  private async refreshDrawerLiveTick(): Promise<void> {
    const targetId = this.selectedAgentId;
    if (!this.started || !targetId) return;

    await this.refreshState();
    if (!this.started || this.selectedAgentId !== targetId) return;

    const current = this.findAgentByIdOrName(targetId);
    if (current?.kind === 'cli') {
      await this.fetchCliLogsForAgent(current);
    } else if (this.drawerRefs) {
      // Keep elapsed timer ticking smoothly even if snapshot didn't change
      this.renderDrawer(false);
    }
  }

  private async fetchCliLogsForAgent(agent: NativeAgentItem): Promise<void> {
    const runId = agent.id.startsWith('cli:') ? agent.id.slice(4) : agent.id;
    if (!runId) return;
    const gen = this.startGeneration;
    const prev = this.cliLogCache.get(agent.id);
    if (!prev) {
      this.cliLogCache.set(agent.id, { text: '', loading: true });
      if (this.selectedAgentId === agent.id) {
        this.renderDrawer(false);
      }
    }

    const res = await sendRuntimeMessage<any>({
      type: 'mcp:swarm-hub-logs',
      runId,
      lastLines: 120,
    });
    if (!this.started || this.startGeneration !== gen) return;

    const data = res && res.data && typeof res.data === 'object' ? res.data : res;
    if (res && res.ok !== false && data) {
      const output = typeof data.output === 'string' ? data.output : '';
      this.cliLogCache.set(agent.id, { text: output, loading: false });
    } else {
      this.cliLogCache.set(agent.id, {
        text: prev?.text || '',
        loading: false,
        error: typeof res?.error === 'string' ? res.error : undefined,
      });
    }

    if (this.selectedAgentId === agent.id) {
      this.renderDrawer(false);
    }
  }

  private ensureRailDom(): RailDomRefs | null {
    if (this.railRefs) return this.railRefs;
    if (typeof document === 'undefined') return null;

    const host = document.createElement('div');
    host.id = NATIVE_AGENTS_RAIL_HOST_ID;
    host.setAttribute('data-mcp-extension-root', 'true');
    const shadow = host.attachShadow({ mode: 'open' });

    const styleEl = document.createElement('style');
    styleEl.textContent = buildRailStylesheet();
    shadow.appendChild(styleEl);

    const root = createEl('div', 'rail-root');
    shadow.appendChild(root);

    // Dock wrapper (used only when sidebar is collapsed & active agents > 0)
    const dockWrap = createEl('div', 'dock-wrap');
    const dockPill = createEl('button', 'dock-pill');
    dockPill.type = 'button';
    dockPill.setAttribute('data-action', 'toggle-dock');
    const dockDot = createEl('span', 'status-dot is-pulse');
    applyStyleProps(dockDot, { backgroundColor: '#22c55e' });
    const dockLabel = createEl('span');
    dockPill.appendChild(dockDot);
    dockPill.appendChild(dockLabel);
    dockPill.addEventListener('click', () => {
      this.dockExpanded = !this.dockExpanded;
      this.renderRailContent();
    });

    // Main Multi-Task Agents card
    const card = createEl('div', 'rail-card');

    const header = createEl('div', 'rail-header');
    const titleEl = createEl('span', 'rail-title');
    const countBadge = createEl('span', 'rail-badge');

    const spawnToggleBtn = createEl('button', 'icon-btn', '+');
    spawnToggleBtn.type = 'button';
    spawnToggleBtn.setAttribute('data-action', 'toggle-spawn');
    spawnToggleBtn.addEventListener('click', () => {
      this.spawnOpen = !this.spawnOpen;
      this.railFeedback = null;
      this.renderRailContent();
      if (this.spawnOpen) {
        try {
          this.railRefs?.spawnTextarea.focus();
        } catch {
          // ignore focus failure in mock DOM
        }
      }
    });

    const stopAllBtn = createEl('button', 'mini-btn danger');
    stopAllBtn.type = 'button';
    stopAllBtn.setAttribute('data-action', 'stop-all');
    stopAllBtn.addEventListener('click', () => {
      void this.handleStopAll();
    });

    header.appendChild(titleEl);
    header.appendChild(countBadge);
    header.appendChild(spawnToggleBtn);
    header.appendChild(stopAllBtn);
    card.appendChild(header);

    const feedbackEl = createEl('div', 'rail-feedback');
    card.appendChild(feedbackEl);

    // Inline mini spawn popover
    const spawnPopover = createEl('div', 'spawn-popover');
    const spawnTextarea = createEl('textarea', 'spawn-textarea');
    spawnTextarea.rows = 2;
    spawnTextarea.setAttribute('data-role', 'spawn-brief');

    const spawnControls = createEl('div', 'spawn-controls');
    const spawnCountSelect = createEl('select', 'spawn-select count');
    spawnCountSelect.setAttribute('data-role', 'spawn-count');
    for (let n = 1; n <= 6; n++) {
      const opt = document.createElement('option');
      opt.value = String(n);
      opt.textContent = `×${n}`;
      spawnCountSelect.appendChild(opt);
    }

    const spawnModelSelect = createEl('select', 'spawn-select');
    spawnModelSelect.setAttribute('data-role', 'spawn-model');
    for (let i = 0; i < SPAWN_MODEL_OPTIONS.length; i++) {
      const preset = SPAWN_MODEL_OPTIONS[i];
      const opt = document.createElement('option');
      opt.value = preset.value;
      opt.textContent = preset.labelEn;
      spawnModelSelect.appendChild(opt);
    }

    spawnControls.appendChild(spawnCountSelect);
    spawnControls.appendChild(spawnModelSelect);

    const spawnActions = createEl('div', 'spawn-actions');
    const spawnCancelBtn = createEl('button', 'mini-btn');
    spawnCancelBtn.type = 'button';
    spawnCancelBtn.setAttribute('data-action', 'spawn-cancel');
    spawnCancelBtn.addEventListener('click', () => {
      this.spawnOpen = false;
      this.railFeedback = null;
      this.renderRailContent();
    });

    const spawnLaunchBtn = createEl('button', 'mini-btn primary');
    spawnLaunchBtn.type = 'button';
    spawnLaunchBtn.setAttribute('data-action', 'spawn-submit');
    spawnLaunchBtn.addEventListener('click', () => {
      void this.handleInlineSpawn();
    });

    spawnActions.appendChild(spawnCancelBtn);
    spawnActions.appendChild(spawnLaunchBtn);

    spawnPopover.appendChild(spawnTextarea);
    spawnPopover.appendChild(spawnControls);
    spawnPopover.appendChild(spawnActions);
    card.appendChild(spawnPopover);

    const listEl = createEl('div', 'agent-list');
    card.appendChild(listEl);

    this.railRefs = {
      host,
      shadow,
      root,
      dockWrap,
      dockPill,
      dockDot,
      dockLabel,
      card,
      titleEl,
      countBadge,
      spawnToggleBtn,
      stopAllBtn,
      feedbackEl,
      spawnPopover,
      spawnTextarea,
      spawnCountSelect,
      spawnModelSelect,
      spawnCancelBtn,
      spawnLaunchBtn,
      listEl,
    };

    return this.railRefs;
  }

  private reconcileMount(bypassCache: boolean): void {
    if (!this.started || !this.site || typeof document === 'undefined') return;

    const anchor = findAgentsNavAnchor(this.site, document as unknown as ParentNode, bypassCache);
    if (anchor && anchor.parentNode) {
      const refs = this.ensureRailDom();
      if (!refs) return;
      insertAfterNode(anchor, refs.host);
      refs.host.setAttribute('data-mcp-mount-mode', 'inline');
      if (this.mountMode !== 'inline') {
        this.mountMode = 'inline';
        this.dockExpanded = false;
        clearChildren(refs.root);
        refs.card.setAttribute('class', 'rail-card');
        refs.root.appendChild(refs.card);
      }
      this.renderRailContent();
      return;
    }

    // Anchor unavailable (collapsed sidebar or not yet rendered)
    const activeCount = this.getActiveAgentCount();
    if (activeCount >= 1 || this.dockExpanded) {
      const refs = this.ensureRailDom();
      if (!refs) return;
      const bodyTarget = document.body ?? document.documentElement;
      if (!bodyTarget) return;
      if (refs.host.parentNode !== bodyTarget) {
        bodyTarget.appendChild(refs.host);
      }
      refs.host.setAttribute('data-mcp-mount-mode', 'docked');
      if (this.mountMode !== 'docked') {
        this.mountMode = 'docked';
        clearChildren(refs.root);
        clearChildren(refs.dockWrap);
        refs.dockWrap.appendChild(refs.dockPill);
        refs.root.appendChild(refs.dockWrap);
      }
      this.renderRailContent();
      return;
    }

    // No anchor and no active agents -> stay completely unmounted
    if (this.railRefs) {
      removeNodeSafely(this.railRefs.host);
    }
    this.mountMode = 'none';
  }

  private renderRailContent(): void {
    const refs = this.railRefs;
    if (!refs) return;

    const copy = getCopy(this.locale);
    const isDark = detectDarkTheme();
    refs.root.setAttribute('data-theme', isDark ? 'dark' : 'light');

    const activeCount = this.getActiveAgentCount();
    const hasActive = activeCount > 0;

    if (this.mountMode === 'docked') {
      const hasAuthRequired = this.mergedAgents.some(a => a.status.toLowerCase() === 'auth_required');
      applyStyleProps(refs.dockDot, { backgroundColor: hasAuthRequired ? '#f59e0b' : '#22c55e' });
      const unit = activeCount === 1 ? copy.dockRunningSingular : copy.dockRunningPlural;
      refs.dockLabel.textContent = `🤖 ${activeCount} ${unit}`;

      if (this.dockExpanded) {
        refs.card.setAttribute('class', 'rail-card dock-panel');
        if (refs.card.parentNode !== refs.dockWrap) {
          refs.dockWrap.insertBefore(refs.card, refs.dockPill);
        }
      } else if (refs.card.parentNode === refs.dockWrap) {
        refs.dockWrap.removeChild(refs.card);
      }
    }

    refs.titleEl.textContent = copy.sectionTitle;
    refs.countBadge.textContent = `${activeCount}/${this.maxWorkers}`;
    refs.countBadge.setAttribute('class', hasActive ? 'rail-badge has-active' : 'rail-badge');

    refs.spawnToggleBtn.setAttribute('title', copy.spawnBtnTitle);
    refs.spawnToggleBtn.setAttribute('aria-expanded', this.spawnOpen ? 'true' : 'false');

    refs.stopAllBtn.textContent = this.stoppingAll ? copy.stopping : copy.stopAll;
    refs.stopAllBtn.disabled = this.stoppingAll;
    applyStyleProps(refs.stopAllBtn, { display: hasActive ? 'inline-flex' : 'none' });

    if (this.railFeedback) {
      refs.feedbackEl.textContent = this.railFeedback.text;
      refs.feedbackEl.setAttribute(
        'class',
        `rail-feedback is-visible ${this.railFeedback.tone === 'error' ? 'is-error' : 'is-ok'}`,
      );
    } else {
      refs.feedbackEl.textContent = '';
      refs.feedbackEl.setAttribute('class', 'rail-feedback');
    }

    // Inline spawn popover labels (preserve textarea/select values!)
    refs.spawnPopover.setAttribute('class', this.spawnOpen ? 'spawn-popover is-open' : 'spawn-popover');
    refs.spawnTextarea.setAttribute('placeholder', copy.spawnPlaceholder);
    refs.spawnCountSelect.setAttribute('aria-label', copy.spawnCountLabel);
    refs.spawnModelSelect.setAttribute('aria-label', copy.spawnModelLabel);
    const modelOpts = refs.spawnModelSelect.children;
    for (let i = 0; i < modelOpts.length && i < SPAWN_MODEL_OPTIONS.length; i++) {
      const preset = SPAWN_MODEL_OPTIONS[i];
      modelOpts[i].textContent = this.locale === 'vi' ? preset.labelVi : preset.labelEn;
    }
    refs.spawnCancelBtn.textContent = copy.spawnCancel;
    refs.spawnLaunchBtn.textContent = this.spawning ? copy.spawnLaunching : copy.spawnLaunch;
    refs.spawnLaunchBtn.disabled = this.spawning;

    // Render live agent list
    clearChildren(refs.listEl);
    const visibleItems = this.mergedAgents.slice(0, MAX_VISIBLE_AGENTS);
    if (visibleItems.length === 0) {
      refs.listEl.appendChild(createEl('div', 'agent-empty', copy.emptyHint));
      return;
    }

    for (let i = 0; i < visibleItems.length; i++) {
      const item = visibleItems[i];
      const meta = formatAgentStatusMeta(item.status, this.locale);
      const isSelected = this.selectedAgentId === item.id;

      const rowBtn = createEl('button', isSelected ? 'agent-row is-selected' : 'agent-row');
      rowBtn.type = 'button';
      rowBtn.setAttribute('data-agent-id', item.id);
      rowBtn.setAttribute('data-agent-status', item.status);
      rowBtn.addEventListener('click', () => {
        this.openDrawer(item.id);
      });

      const topRow = createEl('div', 'agent-row-top');
      const dot = createEl('span', meta.pulse ? 'status-dot is-pulse' : 'status-dot');
      applyStyleProps(dot, { backgroundColor: meta.color });
      topRow.appendChild(dot);

      topRow.appendChild(createEl('span', 'agent-name', item.name));

      if (item.status.toLowerCase() === 'auth_required') {
        topRow.appendChild(createEl('span', 'auth-pill', copy.signInBadge));
      } else {
        topRow.appendChild(createEl('span', 'model-pill', formatCompactModelLabel(item.model, item.kind)));
      }

      const preview = extractCompactPreviewLine(item) || meta.label;
      const previewEl = createEl('div', 'agent-preview', preview);

      rowBtn.appendChild(topRow);
      rowBtn.appendChild(previewEl);
      refs.listEl.appendChild(rowBtn);
    }
  }

  private ensureDrawerMounted(): DrawerDomRefs | null {
    if (typeof document === 'undefined') return null;
    const bodyTarget = document.body ?? document.documentElement;
    if (!bodyTarget) return null;

    if (this.drawerRefs) {
      if (this.drawerRefs.host.parentNode !== bodyTarget) {
        bodyTarget.appendChild(this.drawerRefs.host);
      }
      return this.drawerRefs;
    }

    const host = document.createElement('div');
    host.id = NATIVE_AGENT_DRAWER_HOST_ID;
    host.setAttribute('data-mcp-extension-root', 'true');
    const shadow = host.attachShadow({ mode: 'open' });

    const styleEl = document.createElement('style');
    styleEl.textContent = buildDrawerStylesheet();
    shadow.appendChild(styleEl);

    const backdrop = createEl('div', 'drawer-backdrop');
    const panel = createEl('div', 'drawer-panel');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'false');

    // Header
    const header = createEl('div', 'drawer-header');
    const titleRow = createEl('div', 'drawer-title-row');
    const titleEl = createEl('span', 'drawer-title');
    const closeBtn = createEl('button', 'drawer-close', '×');
    closeBtn.type = 'button';
    closeBtn.setAttribute('data-action', 'close-drawer');
    closeBtn.addEventListener('click', () => {
      this.closeDrawer();
    });
    titleRow.appendChild(titleEl);
    titleRow.appendChild(closeBtn);

    const metaRow = createEl('div', 'drawer-meta-row');
    const statusPill = createEl('span', 'pill');
    const statusDot = createEl('span', 'status-dot');
    const statusText = createEl('span');
    statusPill.appendChild(statusDot);
    statusPill.appendChild(statusText);

    const kindPill = createEl('span', 'pill');
    const rolePill = createEl('span', 'pill');
    const modelPill = createEl('span', 'pill');
    const elapsedPill = createEl('span', 'pill');

    metaRow.appendChild(statusPill);
    metaRow.appendChild(kindPill);
    metaRow.appendChild(rolePill);
    metaRow.appendChild(modelPill);
    metaRow.appendChild(elapsedPill);

    const actionsRow = createEl('div', 'drawer-actions');
    const openChatBtn = createEl('button', 'btn primary');
    openChatBtn.type = 'button';
    openChatBtn.setAttribute('data-action', 'open-chat');
    openChatBtn.addEventListener('click', () => {
      void this.handleOpenActiveChat();
    });

    const stopBtn = createEl('button', 'btn danger');
    stopBtn.type = 'button';
    stopBtn.setAttribute('data-action', 'stop-agent');
    stopBtn.addEventListener('click', () => {
      void this.handleStopActiveAgent();
    });

    actionsRow.appendChild(openChatBtn);
    actionsRow.appendChild(stopBtn);

    header.appendChild(titleRow);
    header.appendChild(metaRow);
    header.appendChild(actionsRow);

    // Body
    const body = createEl('div', 'drawer-body');

    const authCallout = createEl('div', 'auth-callout');
    authCallout.setAttribute('data-callout', 'auth-required');
    const authTitle = createEl('div', 'auth-callout-title');
    const authBody = createEl('div', 'auth-callout-body');
    const authFocusBtn = createEl('button', 'btn amber');
    authFocusBtn.type = 'button';
    authFocusBtn.setAttribute('data-action', 'focus-sign-in');
    authFocusBtn.addEventListener('click', () => {
      void this.handleOpenActiveChat();
    });
    authCallout.appendChild(authTitle);
    authCallout.appendChild(authBody);
    authCallout.appendChild(authFocusBtn);

    const briefDetails = document.createElement('details');
    briefDetails.setAttribute('class', 'brief-box');
    const briefSummary = document.createElement('summary');
    const briefText = createEl('div', 'brief-text');
    briefDetails.appendChild(briefSummary);
    briefDetails.appendChild(briefText);

    const streamWrap = createEl('div', 'stream-wrap');
    const streamBar = createEl('div', 'stream-bar');
    const streamTitle = createEl('span');
    const streamActivity = createEl('span', 'stream-activity');
    streamBar.appendChild(streamTitle);
    streamBar.appendChild(streamActivity);

    const streamPre = createEl('pre', 'stream-pre');
    streamPre.setAttribute('data-role', 'live-stream');
    streamWrap.appendChild(streamBar);
    streamWrap.appendChild(streamPre);

    body.appendChild(authCallout);
    body.appendChild(briefDetails);
    body.appendChild(streamWrap);

    // Footer: Quick Follow-up Input (for active New-Chat agents)
    const footer = createEl('div', 'drawer-footer');
    const followupForm = createEl('form', 'followup-form');
    const followupInput = createEl('input', 'followup-input');
    followupInput.type = 'text';
    followupInput.setAttribute('data-role', 'followup-input');

    const followupSendBtn = createEl('button', 'btn primary');
    followupSendBtn.type = 'submit';
    followupSendBtn.setAttribute('data-action', 'send-followup');

    followupForm.addEventListener('submit', event => {
      event.preventDefault();
      void this.handleSendFollowup();
    });

    followupForm.appendChild(followupInput);
    followupForm.appendChild(followupSendBtn);

    const followupFeedback = createEl('div', 'followup-feedback');
    footer.appendChild(followupForm);
    footer.appendChild(followupFeedback);

    panel.appendChild(header);
    panel.appendChild(body);
    panel.appendChild(footer);
    backdrop.appendChild(panel);
    shadow.appendChild(backdrop);

    bodyTarget.appendChild(host);

    this.drawerRefs = {
      host,
      shadow,
      panel,
      titleEl,
      closeBtn,
      statusPill,
      statusDot,
      statusText,
      kindPill,
      rolePill,
      modelPill,
      elapsedPill,
      openChatBtn,
      stopBtn,
      authCallout,
      authTitle,
      authBody,
      authFocusBtn,
      briefDetails,
      briefSummary,
      briefText,
      streamTitle,
      streamActivity,
      streamPre,
      footer,
      followupForm,
      followupInput,
      followupSendBtn,
      followupFeedback,
    };

    return this.drawerRefs;
  }

  private renderDrawer(forceScrollToBottom: boolean): void {
    const refs = this.drawerRefs;
    const targetId = this.selectedAgentId;
    if (!refs || !targetId) return;

    const copy = getCopy(this.locale);
    refs.panel.setAttribute('data-theme', detectDarkTheme() ? 'dark' : 'light');
    refs.closeBtn.setAttribute('title', copy.closeDrawerTitle);

    const agent = this.findAgentByIdOrName(targetId);
    if (!agent) {
      refs.titleEl.textContent = targetId;
      refs.statusText.textContent = formatAgentStatusMeta('closed', this.locale).label;
      applyStyleProps(refs.statusDot, { backgroundColor: '#94a3b8' });
      refs.statusDot.setAttribute('class', 'status-dot');
      refs.kindPill.textContent = '';
      applyStyleProps(refs.kindPill, { display: 'none' });
      applyStyleProps(refs.rolePill, { display: 'none' });
      applyStyleProps(refs.modelPill, { display: 'none' });
      applyStyleProps(refs.elapsedPill, { display: 'none' });
      applyStyleProps(refs.openChatBtn, { display: 'none' });
      applyStyleProps(refs.stopBtn, { display: 'none' });
      refs.authCallout.setAttribute('class', 'auth-callout');
      refs.briefSummary.textContent = copy.briefSummary;
      refs.briefText.textContent = copy.briefEmpty;
      refs.streamTitle.textContent = copy.liveOutputTitle;
      refs.streamActivity.textContent = '';
      refs.streamPre.textContent = copy.agentNotFound;
      refs.footer.setAttribute('class', 'drawer-footer');
      return;
    }

    const meta = formatAgentStatusMeta(agent.status, this.locale);
    const normalizedStatus = agent.status.trim().toLowerCase();
    const isActive = isNativeAgentActive(agent.status);
    const isAuthRequired = normalizedStatus === 'auth_required';
    const isClosed =
      normalizedStatus === 'closed' || normalizedStatus === 'cancelled' || normalizedStatus === 'canceled' || normalizedStatus === 'stopped';

    refs.titleEl.textContent = agent.name;
    refs.statusDot.setAttribute('class', meta.pulse ? 'status-dot is-pulse' : 'status-dot');
    applyStyleProps(refs.statusDot, { backgroundColor: meta.color });
    refs.statusText.textContent = meta.label;

    refs.kindPill.textContent = agent.kind === 'cli' ? copy.kindCli : copy.kindChat;
    applyStyleProps(refs.kindPill, { display: 'inline-flex' });

    if (agent.role) {
      refs.rolePill.textContent = agent.role;
      applyStyleProps(refs.rolePill, { display: 'inline-flex' });
    } else {
      applyStyleProps(refs.rolePill, { display: 'none' });
    }

    refs.modelPill.textContent = agent.model || (agent.kind === 'cli' ? 'CLI' : 'Auto');
    applyStyleProps(refs.modelPill, { display: 'inline-flex' });

    const elapsed = formatElapsedDuration(agent.createdAt, agent.updatedAt, isActive);
    if (elapsed) {
      refs.elapsedPill.textContent = elapsed;
      applyStyleProps(refs.elapsedPill, { display: 'inline-flex' });
    } else {
      applyStyleProps(refs.elapsedPill, { display: 'none' });
    }

    // Header actions
    if (agent.kind === 'chat') {
      refs.openChatBtn.textContent = copy.openChat;
      refs.openChatBtn.disabled = isClosed && !agent.chatUrl;
      applyStyleProps(refs.openChatBtn, { display: 'inline-flex' });
    } else {
      applyStyleProps(refs.openChatBtn, { display: 'none' });
    }

    refs.stopBtn.textContent = copy.stopAgent;
    refs.stopBtn.disabled = isClosed;
    applyStyleProps(refs.stopBtn, { display: isClosed ? 'none' : 'inline-flex' });

    // Auth required amber callout
    refs.authCallout.setAttribute('class', isAuthRequired ? 'auth-callout is-visible' : 'auth-callout');
    refs.authTitle.textContent = copy.authCalloutTitle;
    refs.authBody.textContent = agent.lastError || copy.authCalloutBody;
    refs.authFocusBtn.textContent = copy.focusSignIn;

    // Collapsible Brief
    refs.briefSummary.textContent = copy.briefSummary;
    refs.briefText.textContent = agent.brief || copy.briefEmpty;

    // Live output stream
    refs.streamTitle.textContent = agent.kind === 'cli' ? copy.liveLogsTitle : copy.liveOutputTitle;
    const activityPieces: string[] = [];
    if (agent.currentActivity) activityPieces.push(agent.currentActivity);
    if (agent.worktreeBranch) activityPieces.push(agent.worktreeBranch);
    refs.streamActivity.textContent = activityPieces.join(' · ');

    let nextStreamText: string;
    if (agent.kind === 'cli') {
      const logEntry = this.cliLogCache.get(agent.id);
      if (logEntry?.loading && !logEntry.text) {
        nextStreamText = copy.liveLoadingLogs;
      } else if (logEntry?.text) {
        nextStreamText = logEntry.text;
      } else if (logEntry?.error) {
        nextStreamText = logEntry.error;
      } else {
        nextStreamText = agent.livePreview || agent.lastReportSnippet || agent.lastError || copy.liveNoLogs;
      }
    } else {
      nextStreamText = agent.livePreview || agent.lastReportSnippet || agent.lastError || copy.liveWaiting;
    }

    const prevStreamText = this.lastStreamTextByAgent.get(agent.id);
    if (prevStreamText !== nextStreamText || refs.streamPre.textContent !== nextStreamText) {
      const pre = refs.streamPre;
      const nearBottom =
        forceScrollToBottom ||
        typeof pre.scrollHeight !== 'number' ||
        typeof pre.clientHeight !== 'number' ||
        pre.scrollHeight - pre.scrollTop - pre.clientHeight <= 36;
      pre.textContent = nextStreamText;
      this.lastStreamTextByAgent.set(agent.id, nextStreamText);
      if (nearBottom && typeof pre.scrollHeight === 'number') {
        try {
          pre.scrollTop = pre.scrollHeight;
        } catch {
          // ignore readonly scrollTop in mock DOM
        }
      }
    }

    // Quick follow-up input for active/non-closed New-Chat agents
    const canFollowup = agent.kind === 'chat' && !isClosed && !isAuthRequired;
    refs.footer.setAttribute('class', canFollowup ? 'drawer-footer is-visible' : 'drawer-footer');
    refs.followupInput.setAttribute('placeholder', copy.followupPlaceholder);
    refs.followupInput.disabled = this.followupSending;
    refs.followupSendBtn.textContent = this.followupSending ? copy.followupSending : copy.followupSend;
    refs.followupSendBtn.disabled = this.followupSending;

    if (this.followupFeedback) {
      refs.followupFeedback.textContent = this.followupFeedback.text;
      refs.followupFeedback.setAttribute(
        'class',
        `followup-feedback is-visible ${this.followupFeedback.tone === 'error' ? 'is-error' : 'is-ok'}`,
      );
    } else {
      refs.followupFeedback.textContent = '';
      refs.followupFeedback.setAttribute('class', 'followup-feedback');
    }
  }

  private async handleInlineSpawn(): Promise<void> {
    const refs = this.railRefs;
    if (!refs || this.spawning || !this.site) return;

    const copy = getCopy(this.locale);
    const rawText = (refs.spawnTextarea.value || '').trim();
    if (!rawText) {
      this.railFeedback = { tone: 'error', text: copy.spawnNeedBrief };
      this.renderRailContent();
      return;
    }

    const countRaw = Number(refs.spawnCountSelect.value);
    const count = Number.isFinite(countRaw) ? Math.max(1, Math.min(6, Math.floor(countRaw))) : 1;
    const model = (refs.spawnModelSelect.value || '').trim();

    const lines = rawText
      .split(/\r?\n+/)
      .map(l => l.trim())
      .filter(Boolean)
      .slice(0, 6);

    const stamp = Date.now().toString(36).slice(-4);
    const briefs = lines.length === 1 && count > 1 ? Array.from({ length: count }, () => lines[0]) : lines;
    const workers = briefs.map((brief, idx) => ({
      name: `agent-${stamp}-${idx + 1}`,
      role: briefs.length > 1 ? `agent-${idx + 1}` : 'helper',
      brief,
      site: this.site,
      ...(model ? { model } : {}),
    }));

    this.spawning = true;
    this.railFeedback = null;
    this.renderRailContent();

    try {
      const stored = await readStorageLocal([ACTIVE_ACCOUNT_EMAIL_STORAGE_KEY, SWARM_WINDOW_MODE_STORAGE_KEY]);
      const accountEmail = asOptionalString(stored[ACTIVE_ACCOUNT_EMAIL_STORAGE_KEY]);
      const windowMode = asOptionalString(stored[SWARM_WINDOW_MODE_STORAGE_KEY]) ?? this.windowMode;

      const res = await sendRuntimeMessage<any>({
        type: 'mcp:swarm-spawn-tabs',
        workers,
        targetSite: this.site,
        windowMode,
        ...(model ? { model } : {}),
        ...(accountEmail ? { accountEmail } : {}),
      });

      if (res && res.ok !== false && res.isError !== true) {
        refs.spawnTextarea.value = '';
        this.spawnOpen = false;
        this.railFeedback = { tone: 'ok', text: copy.spawnOk(workers.length) };
        await this.refreshState();
      } else {
        this.railFeedback = {
          tone: 'error',
          text: asOptionalString(res?.error) ?? copy.spawnErr,
        };
      }
    } finally {
      this.spawning = false;
      this.renderRailContent();
    }
  }

  private async handleStopAll(): Promise<void> {
    if (this.stoppingAll) return;
    this.stoppingAll = true;
    this.renderRailContent();

    try {
      const hasActiveChat = this.chatAgents.some(a => isNativeAgentActive(a.status));
      const hasActiveCli = this.cliAgents.some(a => isNativeAgentActive(a.status));
      const tasks: Array<Promise<unknown>> = [];
      if (hasActiveChat || !hasActiveCli) {
        tasks.push(sendRuntimeMessage({ type: 'mcp:swarm-stop-all' }));
      }
      if (hasActiveCli) {
        tasks.push(sendRuntimeMessage({ type: 'mcp:swarm-hub-cancel', all: true }));
      }
      await Promise.all(tasks);
      await this.refreshState();
    } finally {
      this.stoppingAll = false;
      this.renderRailContent();
    }
  }

  private async handleOpenActiveChat(): Promise<void> {
    if (!this.selectedAgentId) return;
    const agent = this.findAgentByIdOrName(this.selectedAgentId);
    if (!agent || agent.kind !== 'chat') return;
    await sendRuntimeMessage({ type: 'mcp:swarm-open-chat', name: agent.name });
  }

  private async handleStopActiveAgent(): Promise<void> {
    if (!this.selectedAgentId) return;
    const agent = this.findAgentByIdOrName(this.selectedAgentId);
    if (!agent) return;
    if (agent.kind === 'chat') {
      await sendRuntimeMessage({ type: 'mcp:swarm-close-worker', name: agent.name });
    } else {
      const runId = agent.id.startsWith('cli:') ? agent.id.slice(4) : agent.id;
      await sendRuntimeMessage({ type: 'mcp:swarm-hub-cancel', runId });
    }
    await this.refreshState();
  }

  private async handleSendFollowup(): Promise<void> {
    const refs = this.drawerRefs;
    if (!refs || !this.selectedAgentId || this.followupSending) return;
    const agent = this.findAgentByIdOrName(this.selectedAgentId);
    if (!agent || agent.kind !== 'chat') return;

    const message = (refs.followupInput.value || '').trim();
    if (!message) return;

    const copy = getCopy(this.locale);
    this.followupSending = true;
    this.followupFeedback = null;
    this.renderDrawer(false);

    try {
      const res = await sendRuntimeMessage<any>({
        type: 'mcp:swarm-post',
        target: agent.name,
        message,
      });

      if (res && res.ok !== false && res.isError !== true) {
        refs.followupInput.value = '';
        this.followupFeedback = { tone: 'ok', text: copy.followupSent };
        await this.refreshState();
      } else {
        this.followupFeedback = {
          tone: 'error',
          text: asOptionalString(res?.error) ?? copy.followupErr,
        };
      }
    } finally {
      this.followupSending = false;
      this.renderDrawer(false);
    }
  }
}
