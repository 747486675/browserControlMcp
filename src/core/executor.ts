import { config } from '../config.js';
import { log } from '../log.js';
import { session, type PendingDialog } from '../browser/session.js';
import { takeSnapshot, takeSnapshotDetailed, type SnapshotDetailedResult, type SnapshotMode } from '../browser/snapshot.js';
import type { Tab } from '../browser/tabs.js';
import { ToolError, normalizeError } from './errors.js';

export type Content =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface ToolResult {
  content: Content[];
  isError?: boolean;
  [k: string]: unknown;
}

export interface RunOptions {
  /** 工具名（日志用） */
  name: string;
  /** 在当前（或指定）标签页的串行队列里执行（默认 true） */
  tabScoped?: boolean;
  /** 指定要操作的标签页 ID（不改变当前活动标签页，常用于后台只读工具） */
  tabId?: string;
  /** 幂等操作：瞬时错误时可放心重试 */
  idempotent?: boolean;
  /** 动作后等待页面平静（默认 true；'fast' 用于普通输入/悬停/滚动等非跳转动作，无网络请求时 80ms 即可返回） */
  settle?: boolean | 'fast';
  /** 是否要求窗口非最小化（默认 true；纯 DOM/a11y 只读工具可设 false 省去 CDP 往返） */
  needsVisible?: boolean;
  /** 结果末尾附带快照模式：false/'none' 不附带，true/'full' 全量，'auto' 大页小变更用 diff，'diff' 强制增量 */
  snapshotAfter?: boolean | SnapshotMode;
  /** 有待处理对话框时也允许执行 */
  allowWithDialog?: boolean;
  /** 写操作指纹（用于检测连续无变化空转/死循环） */
  trackStuckKey?: string;
}

export interface ActionContext {
  tab: Tab;
  /** 工具总超时触发时被 abort；副作用动作前应检查，避免超时返回后仍继续执行 */
  signal: AbortSignal;
  /** 在等待用户确认期间暂停工具总超时计时器（确认本身有独立的 confirmTimeoutMs 兜底） */
  withPausedTimeout: <T>(fn: () => Promise<T>) => Promise<T>;
}

export interface ActionOutput {
  text?: string;
  images?: { data: string; mimeType: string }[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class DialogInterrupt {
  constructor(public dialog: PendingDialog) {}
}

class PausableDeadline {
  private remaining: number;
  private startedAt = 0;
  private timer: NodeJS.Timeout | undefined;
  private pauseDepth = 0;
  private fired = false;
  private stopped = false;

  constructor(ms: number, private onExpire: () => void) {
    this.remaining = Math.max(1, ms);
    this.arm();
  }

  private arm() {
    if (this.stopped || this.fired || this.pauseDepth > 0) return;
    this.startedAt = Date.now();
    this.timer = setTimeout(() => {
      this.fired = true;
      this.timer = undefined;
      this.onExpire();
    }, this.remaining);
  }

  pause() {
    if (this.stopped || this.fired) return;
    this.pauseDepth++;
    if (this.pauseDepth === 1 && this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
      const elapsed = Date.now() - this.startedAt;
      // 恢复后至少留 5s 给后续动作完成，避免用户点“允许”后立刻撞上剩余几毫秒的超时
      this.remaining = Math.max(5_000, this.remaining - elapsed);
    }
  }

  resume() {
    if (this.stopped || this.fired || this.pauseDepth === 0) return;
    this.pauseDepth--;
    if (this.pauseDepth === 0) this.arm();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}

interface RunControl {
  signal: AbortSignal;
  withPausedTimeout: <T>(fn: () => Promise<T>) => Promise<T>;
}

interface ResolvedRunOptions {
  name: string;
  tabScoped: boolean;
  tabId: string | undefined;
  idempotent: boolean;
  settle: boolean | 'fast';
  needsVisible: boolean;
  snapshotMode: SnapshotMode;
  allowWithDialog: boolean;
  trackStuckKey: string | undefined;
}

function normalizeSnapshotMode(v: boolean | SnapshotMode | undefined): SnapshotMode {
  if (v === true) return 'full';
  if (!v || v === 'none') return 'none';
  return v;
}

/**
 * 统一执行流水线：
 *   确保连接 → 检查对话框 → 取目标标签页 → 串行排队 →
 *   执行动作（与"对话框出现"赛跑）→ 等待页面平静 → 汇总事件与诊断/空转检测 → 按需附带快照
 * 每一次调用都有总超时（等待用户确认弹窗期间暂停计时），任何错误都转换成带下一步建议的标准错误。
 */
export async function run(opts: RunOptions, action: (ctx: ActionContext) => Promise<ActionOutput | void>): Promise<ToolResult> {
  const started = Date.now();
  const o: ResolvedRunOptions = {
    name: opts.name,
    tabScoped: opts.tabScoped ?? true,
    tabId: opts.tabId?.trim() || undefined,
    idempotent: opts.idempotent ?? false,
    settle: opts.settle ?? true,
    needsVisible: opts.needsVisible ?? true,
    snapshotMode: normalizeSnapshotMode(opts.snapshotAfter),
    allowWithDialog: opts.allowWithDialog ?? false,
    trackStuckKey: opts.trackStuckKey,
  };
  const ac = new AbortController();
  let deadline!: PausableDeadline;
  const timeout = new Promise<never>((_, reject) => {
    deadline = new PausableDeadline(config.toolTimeout, () => {
      const err = new ToolError('TIMEOUT', `工具 ${o.name} 超过总时限 ${config.toolTimeout}ms`, {
        hint: '浏览器可能卡住了。可调用 browser_status 或 screenshot 查看状态。',
      });
      ac.abort(err);
      reject(err);
    });
  });
  const ctrl: RunControl = {
    signal: ac.signal,
    withPausedTimeout: async <T>(fn: () => Promise<T>): Promise<T> => {
      deadline.pause();
      try {
        return await fn();
      } finally {
        deadline.resume();
      }
    },
  };
  const execPromise = execute(o, action, ctrl);
  // 防止超时后后台 promise 延迟 reject 触发 unhandledRejection
  execPromise.catch(() => undefined);
  try {
    const result = await Promise.race([execPromise, timeout]);
    log.info(`✓ ${o.name} ${Date.now() - started}ms`);
    return result;
  } catch (e) {
    const te = normalizeError(e);
    log.warn(`✗ ${o.name} ${te.code} ${te.message} (${Date.now() - started}ms)`);
    return await errorResult(te, o);
  } finally {
    deadline.stop();
  }
}

async function execute(
  o: ResolvedRunOptions,
  action: (ctx: ActionContext) => Promise<ActionOutput | void>,
  ctrl: RunControl,
): Promise<ToolResult> {
  for (let attempt = 0; ; attempt++) {
    if (ctrl.signal.aborted) throw ctrl.signal.reason;
    try {
      return await attemptOnce(o, action, ctrl);
    } catch (e) {
      if (ctrl.signal.aborted) throw ctrl.signal.reason;
      let te = normalizeError(e);
      if ((te.code === 'TAB_CLOSED' || te.code === 'BROWSER_DISCONNECTED') && attempt === 0) {
        // 浏览器刚被关掉时，Playwright 可能还没收到断开事件；稍等再确认
        await sleep(300);
        if (ctrl.signal.aborted) throw ctrl.signal.reason;
        if (!session.connected) {
          te = new ToolError('BROWSER_DISCONNECTED', te.message, { transient: true, beforeDispatch: true, cause: e });
        }
      }
      const retryable = te.transient && (o.idempotent || te.beforeDispatch);
      if (attempt === 0 && retryable && !ctrl.signal.aborted) {
        log.info(`重试 ${o.name}：${te.code}`);
        await sleep(te.code === 'BROWSER_DISCONNECTED' ? 500 : 300);
        continue;
      }
      throw te;
    }
  }
}

async function resolveTargetTab(tabId?: string): Promise<Tab> {
  if (tabId) {
    await session.ensure();
    const t = session.tabs.byId(tabId);
    if (!t || t.closed) {
      throw new ToolError('TAB_CLOSED', `标签页 ${tabId} 不存在或已关闭`, { beforeDispatch: true });
    }
    return t;
  }
  return session.activeTab();
}

async function attemptOnce(
  o: ResolvedRunOptions,
  action: (ctx: ActionContext) => Promise<ActionOutput | void>,
  ctrl: RunControl,
): Promise<ToolResult> {
  await session.ensure();
  if (ctrl.signal.aborted) throw ctrl.signal.reason;

  const pending = session.activeDialog();
  if (pending && !o.allowWithDialog) {
    const d = pending;
    throw new ToolError('DIALOG_OPEN', `页面上有未处理的 ${d.type} 对话框：「${d.message}」`);
  }

  if (!o.tabScoped) {
    const out = (await action({ tab: undefined as unknown as Tab, signal: ctrl.signal, withPausedTimeout: ctrl.withPausedTimeout })) || {};
    if (ctrl.signal.aborted) throw ctrl.signal.reason;
    return buildResult(o, out, undefined, false, []);
  }

  const tab = await resolveTargetTab(o.tabId);
  return tab.enqueue(async () => {
    if (ctrl.signal.aborted) throw ctrl.signal.reason;
    if (tab.closed) throw new ToolError('TAB_CLOSED', `标签页 ${tab.id} 已关闭`, { beforeDispatch: true, transient: !o.tabId });
    if (o.needsVisible && !o.tabId && (await tab.ensureWindowShown())) {
      session.pushEvent('浏览器窗口处于最小化状态（不会渲染，操作会卡住），已自动还原。');
    }
    const navBefore = tab.navCount;
    const diagBefore = tab.diagSeq;
    const netCountBefore = tab.networkFailures.length;
    const consoleCountBefore = tab.consoleErrors.length;
    const dialogWatch = session.waitForDialog();
    let out: ActionOutput | void;
    let interruptedBy: PendingDialog | null = null;
    try {
      const actionPromise = action({ tab, signal: ctrl.signal, withPausedTimeout: ctrl.withPausedTimeout });
      const res = await Promise.race([actionPromise, dialogWatch.promise.then((d) => new DialogInterrupt(d))]);
      if (res instanceof DialogInterrupt) {
        // 动作触发了对话框：动作本身会一直阻塞到对话框被处理，这里先返回，让 AI 调用 handle_dialog
        interruptedBy = res.dialog;
        actionPromise.catch((e) => log.debug('对话框期间的动作结束', e));
        out = {};
      } else {
        out = res;
      }
      log.debug(`${o.name}: 动作完成${interruptedBy ? '（被对话框打断）' : ''}`);
    } finally {
      dialogWatch.cancel();
    }

    if (ctrl.signal.aborted) throw ctrl.signal.reason;

    if (interruptedBy) {
      return buildResult(
        o,
        { text: `${out?.text ?? '动作已执行'}\n⚠ 页面弹出了 ${interruptedBy.type} 对话框：「${interruptedBy.message}」。请调用 handle_dialog 处理（accept 确认 / dismiss 取消）。` },
        undefined,
        false,
        [],
      );
    }

    if (o.settle) await settleTab(tab, navBefore, o.settle === 'fast' ? 80 : config.settleQuiet);
    log.debug(`${o.name}: settle 完成`);
    if (ctrl.signal.aborted) throw ctrl.signal.reason;

    const navigated = tab.navCount !== navBefore;
    const extraEvents: string[] = [];
    if (tab.diagSeq > diagBefore) {
      const newNet = tab.networkFailures.slice(Math.min(netCountBefore, tab.networkFailures.length));
      const newConsole = tab.consoleErrors.slice(Math.min(consoleCountBefore, tab.consoleErrors.length));
      if (newNet.length) {
        const last = newNet[newNet.length - 1];
        const detail = last.status ? `${last.method} ${last.url} -> HTTP ${last.status}` : `${last.method} ${last.url} (${last.error})`;
        extraEvents.push(`检测到 ${newNet.length} 个失败请求（如 ${detail}），可调用 page_diagnostics 查看详情`);
      }
      if (newConsole.length) {
        extraEvents.push(`检测到 ${newConsole.length} 条控制台报错，可调用 page_diagnostics 查看详情`);
      }
    }
    return buildResult(o, out || {}, tab, navigated, extraEvents);
  });
}

/**
 * 等待页面平静：
 * - 动作结束后至少观察 quietMs 毫秒（普通写操作 80ms，点击/导航/提交为 settleQuiet 300ms）；
 * - 期间若发生跳转，等待 DOMContentLoaded 并切回完整 settleQuiet；
 * - 若动作期间发起了网络请求，则等待全部请求结束并保持安静 settleQuiet；总时长不超过 settleMax。
 */
export async function settleTab(tab: Tab, navBefore: number, initialQuietMs = config.settleQuiet): Promise<void> {
  const actionEnd = Date.now();
  const deadline = actionEnd + config.settleMax;
  let navSeen = navBefore;
  let sawActivity = tab.pendingRequests() > 0 || tab.lastNetActivity >= actionEnd - 50;
  while (Date.now() < deadline) {
    if (tab.closed || session.pendingDialog) return;
    if (tab.navCount !== navSeen) {
      navSeen = tab.navCount;
      sawActivity = true;
      await tab.waitDomReady(Math.max(1, deadline - Date.now()));
      continue;
    }
    if (tab.pendingRequests() > 0 || tab.lastNetActivity > actionEnd) sawActivity = true;
    const needQuiet = sawActivity ? config.settleQuiet : initialQuietMs;
    const quietSince = Math.max(tab.lastNetActivity, actionEnd);
    if (tab.pendingRequests() === 0 && Date.now() - quietSince >= needQuiet) return;
    await sleep(30);
  }
}

async function buildResult(
  o: ResolvedRunOptions,
  out: ActionOutput,
  tab: Tab | undefined,
  navigated: boolean,
  extraEvents: string[],
): Promise<ToolResult> {
  const parts: string[] = [];
  if (out.text) parts.push(out.text);

  let snapRes: SnapshotDetailedResult | null = null;
  let snapNote = '';
  const current = o.tabId ? tab : (session.tabs.active ?? tab);
  if (o.snapshotMode !== 'none' && !session.activeDialog()) {
    if (current && !current.closed) {
      // 快照期间如果弹出对话框，页面会被阻塞，快照也会卡住，所以同样要与"对话框出现"赛跑
      const watch = session.waitForDialog();
      const snapPromise = takeSnapshotDetailed(current, { mode: o.snapshotMode });
      try {
        const res = await Promise.race([snapPromise, watch.promise.then(() => null)]);
        if (res === null) snapPromise.catch(() => undefined);
        snapRes = res;
      } catch (e) {
        snapNote = `（快照获取失败：${normalizeError(e).message}。可稍后调用 snapshot）`;
      } finally {
        watch.cancel();
      }
    }
  }

  const events = [...session.drainEvents(), ...session.collectDownloadEvents(), ...extraEvents];
  if (navigated && tab) events.unshift(`页面已跳转到：${tab.page.url()}`);

  // 空转/死循环检测：写操作连续 2 次以上未引起 URL 或快照变化时主动预警
  if (o.trackStuckKey && snapRes && current && current === tab && !navigated) {
    const streak = current.recordActionOutcome(o.trackStuckKey, current.page.url(), snapRes.hash);
    if (streak >= 2) {
      events.push(
        `⚠ 连续 ${streak} 次执行「${o.trackStuckKey}」后页面未发生变化。该元素可能未绑定事件、被逻辑拦截或已到边界，建议换用父/子元素、screenshot(annotate=true) 检查视觉状态，或调用 page_diagnostics 查看接口/脚本报错。`,
      );
    }
  }

  const pd = session.activeDialog();
  if (pd && !parts.some((p) => p.includes('handle_dialog'))) {
    events.push(`⚠ 页面弹出了 ${pd.type} 对话框：「${pd.message}」，请调用 handle_dialog 处理（accept 确认 / dismiss 取消）。`);
  }
  if (events.length) parts.push(`事件：\n${events.map((e) => `- ${e}`).join('\n')}`);
  if (snapRes) parts.push(`当前页面快照：\n${snapRes.text}`);
  if (snapNote) parts.push(snapNote);

  const content: Content[] = [{ type: 'text', text: parts.join('\n\n') || 'OK' }];
  for (const img of out.images ?? []) content.push({ type: 'image', data: img.data, mimeType: img.mimeType });
  return { content };
}

async function errorResult(te: ToolError, o: ResolvedRunOptions): Promise<ToolResult> {
  const events = [...session.drainEvents(), ...session.collectDownloadEvents()];
  let text = `错误 [${te.code}]：${te.message}\n建议：${te.hint}`;
  if (events.length) text += `\n\n事件：\n${events.map((e) => `- ${e}`).join('\n')}`;

  // REF_STALE / ELEMENT_NOT_INTERACTABLE 时自动附带一份轻量可交互元素快照，省掉 AI 额外调一次 snapshot
  if ((te.code === 'REF_STALE' || te.code === 'ELEMENT_NOT_INTERACTABLE') && session.connected && !session.activeDialog()) {
    const target = o.tabId ? session.tabs.byId(o.tabId) : session.tabs.active;
    if (target && !target.closed) {
      const watch = session.waitForDialog();
      const snapPromise = takeSnapshot(target, { interactiveOnly: true, maxChars: 8_000, updateCache: false });
      try {
        const snap = await Promise.race([
          snapPromise,
          watch.promise.then(() => null),
          sleep(2_000).then(() => null),
        ]);
        if (snap) text += `\n\n当前页面可交互元素快照（供直接重试）：\n${snap}`;
        else snapPromise.catch(() => undefined);
      } catch {
        /* 恢复快照失败不影响主错误返回 */
      } finally {
        watch.cancel();
      }
    }
  }
  return { content: [{ type: 'text', text }], isError: true };
}
