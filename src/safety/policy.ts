import { randomUUID } from 'node:crypto';
import type { Frame, Locator, Page } from 'playwright-core';
import { config } from '../config.js';
import { ToolError } from '../core/errors.js';
import { log } from '../log.js';
import type { Tab } from '../browser/tabs.js';
import { getRelay } from '../extension/relay.js';
import { audit } from './audit.js';

/**
 * 安全策略：在写操作真正执行之前检查。
 * - 插件只读模式：直接拦截所有写操作并返回 READONLY_MODE；
 * - 敏感网站（网银、支付、邮箱等）：任何写操作都要用户确认；
 * - 上传本地文件（upload_file）：无论站点是否信任，一律要用户确认；
 * - 其他网站：危险动作（提交、支付、删除、输入密码、聚焦按钮按回车/空格等）要确认，信任（永久或会话级）网站免确认；
 * - 无法读取元素属性时采用 fail-closed（要求确认），而不是静默放行；
 * - 确认弹窗由浏览器插件弹出，AI 无法绕过；被拒绝时抛出 ACTION_DENIED。
 */

export type GuardAction =
  | 'click'
  | 'type'
  | 'press_key'
  | 'select_option'
  | 'upload_file'
  | 'fill_form'
  | 'drag'
  | 'click_at';

export interface GuardInput {
  action: GuardAction;
  tab: Tab;
  locator?: Locator;
  /** click_at 坐标点击时用于通过 elementFromPoint 还原目标 DOM 元素 */
  point?: { x: number; y: number };
  /** AI 提供的操作意图说明（透传给确认弹窗便于用户理解） */
  elementDesc?: string;
  value?: string;
  submit?: boolean;
  key?: string;
  signal?: AbortSignal;
  withPausedTimeout?: <T>(fn: () => Promise<T>) => Promise<T>;
}

export interface ElementMeta {
  tag: string;
  type: string;
  role: string;
  isContentEditable: boolean;
  isSecret: boolean;
}

export interface GuardResult {
  isSecret: boolean;
  meta: ElementMeta | null;
}

export interface BatchFormFieldGuard {
  ref: string;
  locator: Locator;
  value: string;
  elementDesc?: string;
}

export interface BatchFormGuardResult {
  secretFlags: boolean[];
  metas: (ElementMeta | null)[];
}

interface ElementInfo {
  tag: string;
  type: string;
  role: string;
  isContentEditable: boolean;
  text: string;
  name: string;
  id: string;
  autocomplete: string;
  placeholder: string;
  inForm: boolean;
  formMethod: string;
  isSubmit: boolean;
  btnText: string;
}

const RISKY_WORDS =
  /(提交|发送|发布|发表|回复|确认|购买|结算|支付|付款|下单|删除|移除|清空|转账|提现|注销|退出登录|授权|绑定|解绑|充值|捐赠|submit|send|post\b|publish|reply|confirm|pay\b|buy|purchase|checkout|place order|order now|delete|remove|erase|transfer|withdraw|authori[sz]e|sign out|log ?out|unsubscribe|donate)/i;
const SECRET_AUTOCOMPLETE = new Set(['current-password', 'new-password', 'one-time-code', 'cc-number', 'cc-csc', 'cc-exp', 'cc-exp-month', 'cc-exp-year']);
const SECRET_HINT = /(passw|pwd|card|cvv|cvc|otp|pin\b|验证码|卡号|密码|安全码|口令)/i;

function describeElement(el: Element): ElementInfo {
  const e = el as HTMLInputElement;
  const tag = el.tagName.toLowerCase();
  const type = (el.getAttribute('type') || '').toLowerCase();
  const role = (el.getAttribute('role') || '').toLowerCase();
  const form = e.form || el.closest('form');
  const btn = el.closest('button,[role=button],a,input[type=submit],input[type=button]') as HTMLElement | null;
  const clean = (s: string | null | undefined) => (s || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return {
    tag,
    type,
    role,
    isContentEditable: !!(el as HTMLElement).isContentEditable,
    text: clean((el as HTMLElement).innerText || e.value || el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt')),
    name: el.getAttribute('name') || '',
    id: el.id || '',
    autocomplete: (el.getAttribute('autocomplete') || '').toLowerCase(),
    placeholder: el.getAttribute('placeholder') || '',
    inForm: !!form,
    formMethod: form ? (form.getAttribute('method') || 'get').toLowerCase() : '',
    isSubmit: (tag === 'button' && (type === '' || type === 'submit') && !!form) || (tag === 'input' && (type === 'submit' || type === 'image')),
    btnText: btn ? clean(btn.innerText || (btn as HTMLInputElement).value || btn.getAttribute('aria-label')) : '',
  };
}

/** 按坐标用 elementFromPoint 读取元素属性（穿透 open Shadow DOM） */
async function describeElementAtPoint(page: Page, x: number, y: number): Promise<{ info: ElementInfo | null; failed: boolean }> {
  try {
    const evalPromise = page.evaluate(([px, py]: [number, number]): ElementInfo | null => {
      let el: Element | null = document.elementFromPoint(px, py);
      while (el && el.shadowRoot) {
        const inner = el.shadowRoot.elementFromPoint(px, py);
        if (!inner || inner === el) break;
        el = inner;
      }
      if (!el) return null;
      const e = el as HTMLInputElement;
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      const role = (el.getAttribute('role') || '').toLowerCase();
      const form = e.form || el.closest('form');
      const btn = el.closest('button,[role=button],a,input[type=submit],input[type=button]') as HTMLElement | null;
      const clean = (s: string | null | undefined) => (s || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      return {
        tag,
        type,
        role,
        isContentEditable: !!(el as HTMLElement).isContentEditable,
        text: clean((el as HTMLElement).innerText || e.value || el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt')),
        name: el.getAttribute('name') || '',
        id: el.id || '',
        autocomplete: (el.getAttribute('autocomplete') || '').toLowerCase(),
        placeholder: el.getAttribute('placeholder') || '',
        inForm: !!form,
        formMethod: form ? (form.getAttribute('method') || 'get').toLowerCase() : '',
        isSubmit: (tag === 'button' && (type === '' || type === 'submit') && !!form) || (tag === 'input' && (type === 'submit' || type === 'image')),
        btnText: btn ? clean(btn.innerText || (btn as HTMLInputElement).value || btn.getAttribute('aria-label')) : '',
      };
    }, [x, y] as [number, number]);
    const timer = new Promise<never>((_, rej) => setTimeout(() => rej(new Error('inspect point timeout')), 2_000));
    const info = await Promise.race([evalPromise, timer]).catch((e) => {
      evalPromise.catch(() => undefined);
      throw e;
    });
    return { info, failed: false };
  } catch (e) {
    log.debug('读取坐标元素信息失败', e);
    return { info: null, failed: true };
  }
}

/** 读取当前聚焦元素信息，支持穿透 open Shadow DOM 与同源/跨域 iframe */
async function describeFocusedElement(page: Page): Promise<{ info: ElementInfo | null; failed: boolean }> {
  type FrameInspect = { kind: 'none' } | { kind: 'frame' } | { kind: 'element'; info: ElementInfo; hasFocus: boolean };
  const inspectFrame = async (frame: Frame): Promise<FrameInspect> => {
    const evalPromise = frame.evaluate((): FrameInspect => {
      let el: Element | null = document.activeElement;
      while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
      if (!el || el === document.body || el === document.documentElement) return { kind: 'none' };
      const tag = el.tagName.toLowerCase();
      if (tag === 'iframe' || tag === 'frame') return { kind: 'frame' };
      const e = el as HTMLInputElement;
      const type = (el.getAttribute('type') || '').toLowerCase();
      const role = (el.getAttribute('role') || '').toLowerCase();
      const form = e.form || el.closest('form');
      const btn = el.closest('button,[role=button],a,input[type=submit],input[type=button]') as HTMLElement | null;
      const clean = (s: string | null | undefined) => (s || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      return {
        kind: 'element',
        hasFocus: document.hasFocus(),
        info: {
          tag,
          type,
          role,
          isContentEditable: !!(el as HTMLElement).isContentEditable,
          text: clean((el as HTMLElement).innerText || e.value || el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt')),
          name: el.getAttribute('name') || '',
          id: el.id || '',
          autocomplete: (el.getAttribute('autocomplete') || '').toLowerCase(),
          placeholder: el.getAttribute('placeholder') || '',
          inForm: !!form,
          formMethod: form ? (form.getAttribute('method') || 'get').toLowerCase() : '',
          isSubmit: (tag === 'button' && (type === '' || type === 'submit') && !!form) || (tag === 'input' && (type === 'submit' || type === 'image')),
          btnText: btn ? clean(btn.innerText || (btn as HTMLInputElement).value || btn.getAttribute('aria-label')) : '',
        },
      };
    });
    const timer = new Promise<never>((_, rej) => setTimeout(() => rej(new Error('inspect timeout')), 2_000));
    try {
      return await Promise.race([evalPromise, timer]);
    } catch (e) {
      evalPromise.catch(() => undefined);
      throw e;
    }
  };

  try {
    const main = await inspectFrame(page.mainFrame());
    if (main.kind === 'element') return { info: main.info, failed: false };
    if (main.kind === 'none') return { info: null, failed: false };
    // 焦点在 iframe 内：遍历子 frame 找出真正持有焦点的控件
    let fallback: ElementInfo | null = null;
    for (const f of page.frames()) {
      if (f === page.mainFrame() || f.isDetached()) continue;
      try {
        const sub = await inspectFrame(f);
        if (sub.kind === 'element') {
          if (sub.hasFocus) return { info: sub.info, failed: false };
          fallback = sub.info;
        }
      } catch {
        /* 单个子 frame 读取失败继续查其他 frame */
      }
    }
    if (fallback) return { info: fallback, failed: false };
    // 焦点确认落在 iframe 内但无法读取内部控件：标记失败以便 fail-closed
    return { info: null, failed: true };
  } catch (e) {
    log.debug('读取焦点元素信息失败', e);
    return { info: null, failed: true };
  }
}

function isSecretField(i: ElementInfo): boolean {
  return i.type === 'password' || SECRET_AUTOCOMPLETE.has(i.autocomplete) || SECRET_HINT.test(`${i.name} ${i.id} ${i.placeholder}`);
}

function isButtonLike(i: ElementInfo): boolean {
  return (
    i.tag === 'button' ||
    i.role === 'button' ||
    i.isSubmit ||
    (i.tag === 'input' && ['submit', 'button', 'image', 'reset'].includes(i.type))
  );
}

export function matchHost(host: string, list: string[]): boolean {
  host = host.toLowerCase();
  return list.some((d) => {
    d = String(d).trim().toLowerCase();
    return !!d && (host === d || host.endsWith('.' + d));
  });
}

let policyCache: { at: number; sensitive: string[]; trusted: string[]; readOnly: boolean } | null = null;

/** 扩展侧模式或策略变更时立即清空策略缓存 */
export function invalidatePolicyCache() {
  policyCache = null;
}

async function getPolicy() {
  if (policyCache && Date.now() - policyCache.at < 10_000) return policyCache;
  const p = await getRelay().callExtension('policy.get', []);
  policyCache = {
    at: Date.now(),
    sensitive: p?.sensitive ?? [],
    trusted: p?.trusted ?? [],
    readOnly: !!p?.readOnly,
  };
  return policyCache;
}

/** 判断动作是否危险，返回原因；不危险返回 null */
function riskOf(input: GuardInput, info: ElementInfo | null, inspectFailed: boolean): string | null {
  if (input.action === 'upload_file') {
    return '即将把你电脑上的本地文件上传到该网站';
  }
  switch (input.action) {
    case 'click':
    case 'click_at': {
      if (inspectFailed) return '无法读取目标元素属性，为安全起见需要你确认';
      if (!info) return null;
      const label = info.btnText || info.text;
      if (RISKY_WORDS.test(label)) return `按钮文字「${label}」看起来会提交/支付/删除`;
      if (info.isSubmit && info.formMethod === 'post') return '这是一个会提交数据的表单按钮';
      return null;
    }
    case 'type': {
      if (inspectFailed) return '无法读取目标输入框属性，为安全起见需要你确认';
      if (info && isSecretField(info)) return '这是密码/验证码/银行卡类输入框';
      if (input.submit && info?.inForm && info.formMethod === 'post') return '输入后会回车提交表单';
      return null;
    }
    case 'press_key': {
      const key = input.key || '';
      const isEnter = /enter/i.test(key);
      const isSpace = /^(space| )$/i.test(key);
      if (!isEnter && !isSpace) return null;
      if (inspectFailed) return `无法读取当前焦点元素属性，按 ${key} 可能触发提交或危险操作`;
      if (!info) return null;
      if (isEnter) {
        if (isSecretField(info)) return '在密码/验证码输入框里按回车会提交';
        if (info.inForm && info.formMethod === 'post') return '按回车会提交表单';
        if ((isButtonLike(info) || info.tag === 'a') && RISKY_WORDS.test(info.btnText || info.text)) {
          return `焦点在「${info.btnText || info.text}」上，按回车会触发提交/支付/删除`;
        }
      }
      if (isSpace && isButtonLike(info)) {
        const label = info.btnText || info.text;
        if (RISKY_WORDS.test(label)) return `焦点在「${label}」上，按空格会触发提交/支付/删除`;
        if (info.isSubmit && info.formMethod === 'post') return '焦点在提交按钮上，按空格会提交表单';
      }
      return null;
    }
    case 'select_option':
    case 'drag': {
      if (inspectFailed) return '无法读取目标元素属性，为安全起见需要你确认';
      return null;
    }
    default:
      return null;
  }
}

function maskValue(input: GuardInput, info: ElementInfo | null): string | undefined {
  if (input.value === undefined) return input.key;
  if (input.action === 'upload_file') {
    return input.value.length > 300 ? input.value.slice(0, 300) + '…' : input.value;
  }
  if (info && isSecretField(info)) return '•'.repeat(Math.min(input.value.length, 8)) || '(空)';
  return input.value.length > 100 ? input.value.slice(0, 100) + '…' : input.value;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

async function requestConfirm(opts: {
  action: GuardAction;
  host: string;
  url: string;
  target: string;
  value?: string;
  note?: string;
  reason: string;
  sensitive: boolean;
  signal?: AbortSignal;
  withPausedTimeout?: <T>(fn: () => Promise<T>) => Promise<T>;
}): Promise<void> {
  if (opts.signal?.aborted) throw opts.signal.reason;
  const base = { action: opts.action, url: opts.url, host: opts.host, target: opts.target, value: opts.value };
  log.info(`请求用户确认：${opts.action} ${opts.host} ${opts.target}（${opts.reason}）`);
  const confirmId = randomUUID();
  const onAbort = () => {
    void getRelay().callExtension('ui.cancelConfirm', [confirmId], 3_000).catch(() => undefined);
  };
  opts.signal?.addEventListener('abort', onAbort, { once: true });

  let answer: string;
  try {
    const ask = () =>
      getRelay().callExtension(
        'ui.confirm',
        [
          {
            id: confirmId,
            host: opts.host,
            url: opts.url,
            action: opts.action,
            target: opts.target,
            value: opts.value,
            note: opts.note,
            reason: opts.reason,
            sensitive: opts.sensitive,
            timeoutMs: config.confirmTimeoutMs,
          },
        ],
        config.confirmTimeoutMs + 10_000,
      );
    answer = opts.withPausedTimeout ? await opts.withPausedTimeout(ask) : await ask();
  } catch (e) {
    audit({ ...base, risk: opts.reason, decision: 'denied-error' });
    throw new ToolError('ACTION_DENIED', `无法向用户确认该操作：${(e as Error).message}`, { beforeDispatch: true });
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
  }

  if (opts.signal?.aborted) {
    audit({ ...base, risk: opts.reason, decision: 'denied-timeout' });
    throw opts.signal.reason;
  }

  const allowed = answer === 'allow' || answer === 'trust' || answer === 'trust-session';
  if (answer === 'trust' || answer === 'trust-session') policyCache = null;
  audit({ ...base, risk: opts.reason, decision: allowed ? `confirmed-${answer}` : 'denied' });
  if (!allowed) {
    throw new ToolError('ACTION_DENIED', `用户拒绝了该操作（${opts.reason}）`, { beforeDispatch: true });
  }
}

export async function guard(input: GuardInput): Promise<GuardResult> {
  if (input.signal?.aborted) throw input.signal.reason;
  const page = input.tab.page;
  const url = page.url();
  const host = hostOf(url);

  let info: ElementInfo | null = null;
  let inspectFailed = false;
  if (input.locator) {
    try {
      info = await input.locator.evaluate(describeElement, undefined, { timeout: 2_000 });
    } catch (e) {
      log.debug('读取元素信息失败', e);
      // 如果元素已经不在页面上，直接报 REF_STALE，不弹无意义的确认窗
      const count = await input.locator.count().catch(() => -1);
      if (count === 0) {
        throw new ToolError('REF_STALE', '目标元素已不存在', { beforeDispatch: true });
      }
      inspectFailed = true;
    }
  } else if (input.point) {
    const res = await describeElementAtPoint(page, input.point.x, input.point.y);
    info = res.info;
    inspectFailed = res.failed;
  } else if (input.action === 'press_key') {
    const res = await describeFocusedElement(page);
    info = res.info;
    inspectFailed = res.failed;
  }

  const isSecret = !!(info && isSecretField(info));
  const meta: ElementMeta | null = info
    ? { tag: info.tag, type: info.type, role: info.role, isContentEditable: info.isContentEditable, isSecret }
    : null;
  const target = info
    ? `${info.tag}${info.type ? `[${info.type}]` : ''} ${info.btnText || info.text || info.name || info.placeholder}`.trim()
    : input.point
      ? `坐标 (${Math.round(input.point.x)}, ${Math.round(input.point.y)})`
      : input.key || '(未知元素)';
  const base = { action: input.action, url, host, target, value: maskValue(input, info) };

  if (config.mode !== 'extension') {
    audit({ ...base, decision: 'allowed' });
    return { isSecret, meta };
  }

  const policy = await getPolicy();
  if (policy.readOnly) {
    audit({ ...base, decision: 'denied-readonly' });
    throw new ToolError('READONLY_MODE', '用户已在浏览器插件中开启只读模式，当前禁止执行写操作', { beforeDispatch: true });
  }

  if (!config.safety) {
    audit({ ...base, decision: 'allowed' });
    return { isSecret, meta };
  }

  const sensitive = matchHost(host, policy.sensitive);
  const alwaysConfirm = sensitive || input.action === 'upload_file';
  const reason = sensitive
    ? '这是敏感网站（网银/支付/邮箱/账号安全等），所有操作都需要你确认'
    : riskOf(input, info, inspectFailed);
  if (reason && !alwaysConfirm && matchHost(host, policy.trusted)) {
    audit({ ...base, risk: reason, decision: 'allowed-trusted' });
    return { isSecret, meta };
  }
  if (!reason) {
    audit({ ...base, decision: 'allowed' });
    return { isSecret, meta };
  }

  await requestConfirm({
    action: input.action,
    host,
    url,
    target,
    value: base.value,
    note: input.elementDesc,
    reason,
    sensitive: alwaysConfirm,
    signal: input.signal,
    withPausedTimeout: input.withPausedTimeout,
  });
  return { isSecret, meta };
}

/** 批量填表安全校验：并行读取各字段属性，整张表单合并为最多一次确认弹窗 */
export async function guardBatchForm(opts: {
  tab: Tab;
  fields: BatchFormFieldGuard[];
  submitLocator?: Locator;
  signal?: AbortSignal;
  withPausedTimeout?: <T>(fn: () => Promise<T>) => Promise<T>;
}): Promise<BatchFormGuardResult> {
  if (opts.signal?.aborted) throw opts.signal.reason;
  const url = opts.tab.page.url();
  const host = hostOf(url);

  const inspectOne = async (loc: Locator, labelForStale: string): Promise<{ info: ElementInfo | null; failed: boolean }> => {
    try {
      return { info: await loc.evaluate(describeElement, undefined, { timeout: 2_000 }), failed: false };
    } catch {
      const count = await loc.count().catch(() => -1);
      if (count === 0) throw new ToolError('REF_STALE', `${labelForStale} 已不存在`, { beforeDispatch: true });
      return { info: null, failed: true };
    }
  };

  const [fieldInspections, submitInspection] = await Promise.all([
    Promise.all(opts.fields.map((f) => inspectOne(f.locator, `ref ${f.ref} 对应的元素`))),
    opts.submitLocator ? inspectOne(opts.submitLocator, '提交按钮') : Promise.resolve(null),
  ]);

  const secretFlags: boolean[] = [];
  const metas: (ElementMeta | null)[] = [];
  const reasons: string[] = [];
  const summaryLines: string[] = [];

  for (let i = 0; i < opts.fields.length; i++) {
    const f = opts.fields[i];
    const { info, failed } = fieldInspections[i];
    const secret = !!(info && isSecretField(info));
    secretFlags.push(secret);
    metas.push(info ? { tag: info.tag, type: info.type, role: info.role, isContentEditable: info.isContentEditable, isSecret: secret } : null);
    const label = f.elementDesc || info?.placeholder || info?.name || info?.text || f.ref;
    const shown = secret ? '•'.repeat(Math.min(f.value.length, 8)) || '(空)' : f.value.slice(0, 40);
    summaryLines.push(`${label}: ${shown}`);
    if (secret) reasons.push(`包含密码/验证码/银行卡字段「${label}」`);
    else if (failed) reasons.push(`无法读取字段「${label}」属性`);
  }

  if (submitInspection) {
    const clickRisk = riskOf({ action: 'click', tab: opts.tab }, submitInspection.info, submitInspection.failed);
    if (clickRisk) reasons.push(clickRisk);
    summaryLines.push(`提交按钮: ${submitInspection.info?.btnText || submitInspection.info?.text || '(提交)'}`);
  }

  const target = `批量填写 ${opts.fields.length} 个字段${opts.submitLocator ? '并提交' : ''}`;
  const value = summaryLines.join('；').slice(0, 240);
  const base = { action: 'fill_form', url, host, target, value };

  if (config.mode !== 'extension') {
    audit({ ...base, decision: 'allowed' });
    return { secretFlags, metas };
  }

  const policy = await getPolicy();
  if (policy.readOnly) {
    audit({ ...base, decision: 'denied-readonly' });
    throw new ToolError('READONLY_MODE', '用户已在浏览器插件中开启只读模式，当前禁止执行写操作', { beforeDispatch: true });
  }

  if (!config.safety) {
    audit({ ...base, decision: 'allowed' });
    return { secretFlags, metas };
  }

  const sensitive = matchHost(host, policy.sensitive);
  const reason = sensitive
    ? '这是敏感网站（网银/支付/邮箱/账号安全等），所有操作都需要你确认'
    : reasons[0] || null;
  if (reason && !sensitive && matchHost(host, policy.trusted)) {
    audit({ ...base, risk: reason, decision: 'allowed-trusted' });
    return { secretFlags, metas };
  }
  if (!reason) {
    audit({ ...base, decision: 'allowed' });
    return { secretFlags, metas };
  }

  await requestConfirm({
    action: 'fill_form',
    host,
    url,
    target,
    value,
    reason,
    sensitive,
    signal: opts.signal,
    withPausedTimeout: opts.withPausedTimeout,
  });
  return { secretFlags, metas };
}
