import { createHash } from 'node:crypto';
import type { Locator, Page } from 'playwright-core';
import { config } from '../config.js';
import { ToolError, normalizeError } from '../core/errors.js';
import type { Tab } from './tabs.js';

/**
 * 元素引用（ref）与页面感知机制。
 * 使用 Playwright 公开 API：page.ariaSnapshot({ mode: 'ai' }) 生成带 [ref=eN] 的可访问性树，
 * 再用 `aria-ref=eN` 定位器找回元素。iframe 内元素的 ref 形如 f1e2。
 * ref 编号只增不减，元素消失后旧 ref 解析不到任何元素 → 判定为 REF_STALE，绝不会误点到别的元素。
 */

const REF_RE = /^(f\d+)?e\d+$/;
const INTERACTIVE_LINE_RE =
  /^-\s+(button|link|textbox|searchbox|combobox|listbox|option|checkbox|radio|switch|slider|spinbutton|menuitem|menuitemcheckbox|menuitemradio|tab|treeitem|input|textarea|select)\b|\[cursor=pointer\]/i;
const ITEM_CONTAINER_RE = /^-\s+(row|listitem|article|dialog|alertdialog|form|group|tabpanel)\b/i;

export type SnapshotMode = 'auto' | 'full' | 'diff' | 'none';

export interface SnapshotOptions {
  /** 只取这个元素及其子树 */
  ref?: string;
  /** 限制层级深度 */
  depth?: number;
  /** 最大字符数（默认 config.snapshotMaxChars） */
  maxChars?: number;
  /** 仅保留可交互控件及其祖先结构容器，过滤纯静态文案 */
  interactiveOnly?: boolean;
  /** 快照返回模式：full 完整、diff 增量变化、auto 大页面小变更时自动用 diff */
  mode?: Exclude<SnapshotMode, 'none'>;
  /** 是否更新 tab.lastSnapshot 缓存（默认完整页快照更新） */
  updateCache?: boolean;
}

export interface SnapshotDetailedResult {
  text: string;
  hash: string;
  isDiff: boolean;
  unchanged: boolean;
}

/** 按行边界截断，绝不把行尾的 [ref=eN] 拦腰截断成另一个错误 ref */
export function truncateAtLineBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const cut = text.lastIndexOf('\n', maxChars);
  if (cut > Math.floor(maxChars * 0.5)) return text.slice(0, cut);
  // 单行超长时仍尽量避开截断 [ref=...] 标记
  const head = text.slice(0, maxChars).replace(/\s*\[ref=[^\]]*$/, '');
  return head;
}

/** 截断单条 find 结果时始终完整保留 [ref=...] 与尾部位置上下文，防止长标题把 ref 截掉 */
export function truncateFindLinePreservingRef(line: string, maxChars = 320): string {
  if (line.length <= maxChars) return line;
  const refMatch = line.match(/(\[ref=(?:f\d+)?e\d+\])/);
  if (!refMatch) return line.slice(0, maxChars - 1) + '…';
  const refTag = refMatch[1];
  const refIdx = line.indexOf(refTag);
  const tail = line.slice(refIdx); // 包含 [ref=...] 及后面的“（位于：...）”
  const keptTail = tail.length > 140 ? `${refTag}${tail.slice(refTag.length, 136)}…` : tail;
  const budget = Math.max(40, maxChars - keptTail.length - 2);
  const prefix = line.slice(0, refIdx).trimEnd();
  if (prefix.length <= budget) return `${prefix} ${keptTail}`.trim();
  return `${prefix.slice(0, budget)}… ${keptTail}`;
}
function hashText(s: string): string {
  return createHash('sha1').update(s).digest('hex').slice(0, 12);
}

/** 从完整 ariaSnapshot YAML 中裁剪出可交互元素及其祖先容器，保留原始缩进与 ref */
export function filterInteractiveYaml(yaml: string): string {
  const lines = yaml.split('\n');
  const keep = new Uint8Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (!INTERACTIVE_LINE_RE.test(trimmed)) continue;
    keep[i] = 1;
    // 保留所有祖先容器行，维持层级上下文
    let curIndent = lines[i].search(/\S/);
    for (let j = i - 1; j >= 0 && curIndent > 0; j--) {
      const pi = lines[j].search(/\S/);
      if (pi >= 0 && pi < curIndent) {
        keep[j] = 1;
        curIndent = pi;
      }
    }
  }
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (keep[i]) out.push(lines[i]);
  }
  return out.join('\n');
}

/**
 * 线性时间增量快照比对：
 * 同时追踪新增/变更行（+ ）与移除行（- ），补充祖先链与紧邻上下文，避免关闭弹窗等纯删除场景被误判为无变化。
 */
export function computeSnapshotDiff(
  prevLines: string[],
  currLines: string[],
): { diffBody: string; changedCount: number; removedCount: number } {
  const prevPositions = new Map<string, number[]>();
  for (let i = 0; i < prevLines.length; i++) {
    const l = prevLines[i];
    let arr = prevPositions.get(l);
    if (!arr) {
      arr = [];
      prevPositions.set(l, arr);
    }
    arr.push(i);
  }

  const changed = new Uint8Array(currLines.length);
  const removedBefore = new Map<number, string[]>();
  let changedCount = 0;
  let removedCount = 0;
  let prevCursor = -1;

  const recordRemoved = (beforeCurrIdx: number, fromPrev: number, toPrevExclusive: number) => {
    if (toPrevExclusive <= fromPrev) return;
    const slice = prevLines.slice(fromPrev, toPrevExclusive);
    removedCount += slice.length;
    const existing = removedBefore.get(beforeCurrIdx);
    if (existing) existing.push(...slice);
    else removedBefore.set(beforeCurrIdx, slice);
  };

  for (let i = 0; i < currLines.length; i++) {
    const l = currLines[i];
    const positions = prevPositions.get(l);
    let matched = -1;
    if (positions) {
      let lo = 0;
      let hi = positions.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (positions[mid] <= prevCursor) lo = mid + 1;
        else hi = mid;
      }
      if (lo < positions.length) {
        const cand = positions[lo];
        if (positions.length <= 3 || cand - prevCursor <= 60) {
          matched = cand;
        }
      }
    }
    if (matched >= 0) {
      if (matched > prevCursor + 1) recordRemoved(i, prevCursor + 1, matched);
      prevCursor = matched;
    } else {
      changed[i] = 1;
      changedCount++;
    }
  }
  if (prevCursor + 1 < prevLines.length) {
    recordRemoved(currLines.length, prevCursor + 1, prevLines.length);
  }

  if (changedCount === 0 && removedCount === 0) return { diffBody: '', changedCount: 0, removedCount: 0 };

  // 选中变更行与移除锚点 + 祖先链 + 上下各 1 行上下文
  const include = new Uint8Array(currLines.length);
  const markWithAncestors = (idx: number) => {
    if (idx < 0 || idx >= currLines.length) return;
    include[idx] = 1;
    if (idx > 0) include[idx - 1] = 1;
    if (idx + 1 < currLines.length) include[idx + 1] = 1;
    let curIndent = currLines[idx].search(/\S/);
    for (let j = idx - 1; j >= 0 && curIndent > 0; j--) {
      const pi = currLines[j].search(/\S/);
      if (pi >= 0 && pi < curIndent) {
        include[j] = 1;
        curIndent = pi;
      }
    }
  };

  for (let i = 0; i < currLines.length; i++) {
    if (changed[i] || removedBefore.has(i)) markWithAncestors(i);
  }
  if (removedBefore.has(currLines.length) && currLines.length > 0) {
    markWithAncestors(currLines.length - 1);
  }

  const formatRemoved = (lines: string[]): string[] => {
    if (lines.length <= 6) return lines.map((l) => `- ${l}`);
    return [...lines.slice(0, 4).map((l) => `- ${l}`), `- ...（此位置共移除 ${lines.length} 行）`];
  };

  const out: string[] = [];
  let prevIncluded = -1;
  for (let i = 0; i < currLines.length; i++) {
    const rem = removedBefore.get(i);
    if (!include[i] && !rem) continue;
    if (prevIncluded >= 0 && i > prevIncluded + 1) out.push('...');
    else if (prevIncluded < 0 && i > 0) out.push('...');
    if (rem) out.push(...formatRemoved(rem));
    if (include[i]) {
      out.push(changed[i] ? `+ ${currLines[i]}` : `  ${currLines[i]}`);
      prevIncluded = i;
    }
  }
  const tailRem = removedBefore.get(currLines.length);
  if (tailRem) out.push(...formatRemoved(tailRem));
  else if (prevIncluded >= 0 && prevIncluded < currLines.length - 1) out.push('...');

  return { diffBody: out.join('\n'), changedCount, removedCount };
}

export async function takeSnapshotDetailed(tab: Tab, opts: SnapshotOptions = {}): Promise<SnapshotDetailedResult> {
  const page = tab.page;
  const titlePromise = page.title().catch(() => '');
  let yaml: string;
  try {
    yaml = opts.ref
      ? await (await resolveRef(tab, opts.ref)).ariaSnapshot({ mode: 'ai', depth: opts.depth, timeout: config.actionTimeout })
      : await snapshotWithRetry(page, opts.depth);
  } catch (e) {
    titlePromise.catch(() => undefined);
    throw normalizeError(e);
  }
  const title = (await titlePromise).replace(/\s+/g, ' ').trim();
  const url = page.url();
  const fullBody = yaml.trim() || '(页面为空)';
  const fullHash = hashText(fullBody);
  const fullLines = fullBody.split('\n');
  const prev = tab.lastSnapshot;

  const isWholePage = !opts.ref && opts.depth === undefined && !opts.interactiveOnly;
  const shouldCache = opts.updateCache ?? isWholePage;
  const mode = opts.mode ?? 'full';

  // 计算是否采用增量快照（仅整页且同一 URL 且有历史快照时）
  if (isWholePage && (mode === 'diff' || mode === 'auto') && prev && prev.url === url) {
    const isSame = prev.hash === fullHash;
    if (isSame) {
      if (shouldCache) tab.lastSnapshot = { url, lines: fullLines, hash: fullHash };
      const header = `[标签页 ${tab.id}] ${title}\nURL: ${url}\n（增量快照：页面与上次相比无变化，共 ${fullLines.length} 行；如需完整结构请调用 snapshot）`;
      return { text: header, hash: fullHash, isDiff: true, unchanged: true };
    }

    const { diffBody, changedCount, removedCount } = computeSnapshotDiff(prev.lines, fullLines);
    if (shouldCache) tab.lastSnapshot = { url, lines: fullLines, hash: fullHash };

    const totalChanges = changedCount + removedCount;
    const baseLen = Math.max(fullLines.length, prev.lines.length, 1);
    const useDiff =
      diffBody.length > 0 &&
      (mode === 'diff' ||
        ((fullLines.length >= 40 || fullBody.length >= 2_000) &&
          totalChanges / baseLen < 0.4 &&
          diffBody.length < fullBody.length * 0.7));

    if (useDiff) {
      const max = opts.maxChars ?? config.snapshotMaxChars;
      let body = diffBody;
      let truncNote = '';
      if (body.length > max) {
        truncNote = `\n... (增量快照已截断，共 ${body.length} 字符。建议用 snapshot/find/read_text 按需查看)`;
        body = truncateAtLineBoundary(body, max);
      }
      const stat = [
        changedCount ? `新增/变更 ${changedCount} 处` : '',
        removedCount ? `移除 ${removedCount} 行` : '',
      ]
        .filter(Boolean)
        .join('，');
      const header = `[标签页 ${tab.id}] ${title}\nURL: ${url}\n（增量快照：${stat}，标 + 为新增/变更、- 为移除；如需完整页面请调用 snapshot）`;
      return {
        text: `${header}\n<page_content untrusted="true">\n${body}\n</page_content>${truncNote}`,
        hash: fullHash,
        isDiff: true,
        unchanged: false,
      };
    }
  } else if (shouldCache && isWholePage) {
    tab.lastSnapshot = { url, lines: fullLines, hash: fullHash };
  }

  let body = opts.interactiveOnly ? filterInteractiveYaml(fullBody) || '(页面没有可交互元素)' : fullBody;
  const tags: string[] = [];
  if (opts.ref) tags.push(`局部快照：${opts.ref}`);
  if (opts.interactiveOnly) tags.push('仅可交互元素');
  const header = `[标签页 ${tab.id}] ${title}\nURL: ${url}${tags.length ? `\n（${tags.join('，')}）` : ''}`;
  const max = opts.maxChars ?? config.snapshotMaxChars;
  let truncNote = '';
  if (body.length > max) {
    truncNote = `\n... (快照过长已截断，共 ${body.length} 字符。建议：用 find 按关键词/role 找元素，用 read_text 读取文字内容，或用 snapshot 的 ref/depth/interactiveOnly 参数缩小范围)`;
    body = truncateAtLineBoundary(body, max);
  }
  return {
    text: `${header}\n<page_content untrusted="true">\n${body}\n</page_content>${truncNote}`,
    hash: fullHash,
    isDiff: false,
    unchanged: !!(prev && prev.url === url && prev.hash === fullHash),
  };
}

export async function takeSnapshot(tab: Tab, opts: SnapshotOptions = {}): Promise<string> {
  return (await takeSnapshotDetailed(tab, opts)).text;
}

/**
 * 在整页快照里按关键词和/或 ARIA 角色查找元素（支持语义容器子树上下文联合匹配）：
 * 例如搜 text="Widget B 查看", role="button" 或 text="G1234 预订", role="button" 时，
 * 即使 "Widget B" / "G1234" 在同行兄弟单元格或卡片标题里、按钮本身只写 "查看"/"预订"，也能一步精准命中。
 */
export async function findInSnapshot(tab: Tab, query: string | undefined, limit: number, role?: string): Promise<string> {
  let yaml: string;
  try {
    yaml = await snapshotWithRetry(tab.page);
  } catch (e) {
    throw normalizeError(e);
  }
  const words = (query || '').toLowerCase().split(/\s+/).filter(Boolean);
  const roleWant = role?.trim().toLowerCase() || '';
  if (!words.length && !roleWant) {
    throw new ToolError('INVALID_ARGUMENT', 'find 需要至少提供 text 或 role 之一', { beforeDispatch: true });
  }

  interface ParsedLine {
    indent: number;
    trimmed: string;
    directLower: string; // 去掉 [ref=...]，保留角色名以兼容 find(text="table")
    contentText: string; // 去掉角色名与所有 [attr] 后的纯内容文本（避免 "b" 误匹配 "button"）
    contentLower: string;
    role: string;
    hasRef: boolean;
    endIdx: number; // 本节点子树的结束行（不含）
    ancestors: number[]; // 所有祖先索引（从外到内）
  }

  const stripAttrs = (s: string) => s.replace(/\s*\[[^\]]+\]/g, '');
  const extractContent = (trimmed: string): string =>
    stripAttrs(trimmed)
      .replace(/^-\s*[a-z0-9_-]+\s*/i, '')
      .replace(/^:\s*/, '')
      .replace(/:$/, '')
      .replace(/^"(.*)"$/, '$1')
      .trim();

  const rawLines = yaml.split('\n');
  const parsed: ParsedLine[] = [];
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const indent = line.search(/\S/);
    const roleMatch = trimmed.match(/^-\s+([a-z0-9_-]+)/i);
    const contentText = extractContent(trimmed);
    parsed.push({
      indent,
      trimmed,
      directLower: trimmed.replace(/\s*\[ref=[^\]]+\]/g, '').toLowerCase(),
      contentText,
      contentLower: contentText.toLowerCase(),
      role: roleMatch ? roleMatch[1].toLowerCase() : '',
      hasRef: /\[ref=/.test(trimmed),
      endIdx: 0,
      ancestors: [],
    });
  }

  // 一趟扫描构建祖先链与每个节点的子树范围 [i, endIdx)
  const stack: number[] = [];
  for (let i = 0; i < parsed.length; i++) {
    while (stack.length && parsed[stack[stack.length - 1]].indent >= parsed[i].indent) {
      parsed[stack.pop()!].endIdx = i;
    }
    parsed[i].ancestors = [...stack];
    stack.push(i);
  }
  while (stack.length) parsed[stack.pop()!].endIdx = parsed.length;

  // 缓存局部语义容器（row/listitem/article/dialog/form/group/tabpanel 或 <=20 行的 generic 卡片）的子树纯内容文本
  const containerCache = new Map<number, { lower: string; summary: string }>();
  const getContainerText = (idx: number): { lower: string; summary: string } => {
    let cached = containerCache.get(idx);
    if (cached) return cached;
    const node = parsed[idx];
    const parts: string[] = [];
    for (let k = idx; k < node.endIdx; k++) {
      if (parsed[k].contentText) parts.push(parsed[k].contentText);
    }
    const joined = parts.join(' ');
    const summary = `${node.role || 'item'}: ${parts.slice(0, 4).join(' | ')}`.slice(0, 100);
    cached = { lower: joined.toLowerCase(), summary };
    containerCache.set(idx, cached);
    return cached;
  };

  const isScopedContainer = (idx: number): boolean => {
    const n = parsed[idx];
    const span = n.endIdx - idx;
    if (span <= 1) return false;
    if (ITEM_CONTAINER_RE.test(n.trimmed)) return span <= 40;
    if (n.role === 'generic') return span <= 20;
    return false;
  };

  const directHits: string[] = [];
  const contextHits: string[] = [];
  let directTotal = 0;
  let contextTotal = 0;

  const formatLine = (i: number, ctxNote?: string) => {
    const n = parsed[i];
    let text = n.trimmed.replace(/^- /, '');
    if (!n.hasRef) {
      for (let j = n.ancestors.length - 1; j >= 0; j--) {
        const anc = parsed[n.ancestors[j]];
        if (anc.hasRef) {
          text += `   ← 所在元素：${anc.trimmed.replace(/^- /, '').slice(0, 140)}`;
          break;
        }
      }
    } else if (ctxNote) {
      text += `   （位于：${ctxNote}）`;
    }
    return truncateFindLinePreservingRef(text, 320);
  };

  for (let i = 0; i < parsed.length; i++) {
    const n = parsed[i];
    const roleOk = !roleWant || n.role === roleWant;
    if (!roleOk) continue;

    if (!words.length || words.every((w) => n.directLower.includes(w))) {
      directTotal++;
      if (directHits.length < limit) directHits.push(formatLine(i));
      continue;
    }

    // 语义容器子树联合匹配：仅比对纯内容文本（不含角色名/ref），避免单字母词误命中 button/cell/ref
    if (words.length >= 1 && (n.hasRef || roleWant)) {
      const selfHits = words.filter((w) => n.contentLower.includes(w)).length;
      if (selfHits > 0 || roleWant) {
        // 只看最近的一层语义条目容器（如 row / listitem / article），不跨行向上串到整张 table
        for (let j = n.ancestors.length - 1; j >= 0; j--) {
          const ancIdx = n.ancestors[j];
          if (!isScopedContainer(ancIdx)) continue;
          const ctx = getContainerText(ancIdx);
          const combined = `${n.contentLower} ${ctx.lower}`;
          if (words.every((w) => combined.includes(w))) {
            contextTotal++;
            if (contextHits.length < limit) contextHits.push(formatLine(i, ctx.summary));
            break;
          }
          // 遇到 row/listitem/article 等条目边界仍未命中，说明不在此条目内，立即停止向上扩散
          if (/^(row|listitem|article)$/.test(parsed[ancIdx].role)) break;
        }
      }
    }
  }

  const hits = [...directHits, ...contextHits].slice(0, limit);
  const total = directTotal + contextTotal;
  const desc = [query ? `包含「${query}」` : '', roleWant ? `role=${roleWant}` : ''].filter(Boolean).join(' 且 ');
  if (!hits.length) return `没有找到${desc}的元素。可换个关键词/角色，或用 read_text 查看页面文字。`;
  return `找到 ${total} 处${desc}的元素${total > hits.length ? `（只列出前 ${hits.length} 处，可调大 limit）` : ''}：\n<page_content untrusted="true">\n${hits.map((h) => `- ${h}`).join('\n')}\n</page_content>`;
}

/** 在浏览器中把 DOM 元素转成紧凑 Markdown（支持 Shadow DOM、标题、链接 href、表格、有序列表及表单当前值） */
function domToMarkdown(root: Element): string {
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'HEAD']);
  const BLOCK_TAGS = new Set(['P', 'DIV', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'MAIN', 'ASIDE', 'NAV', 'BLOCKQUOTE', 'FORM', 'FIELDSET']);

  const isHidden = (el: Element): boolean => {
    if (SKIP_TAGS.has(el.tagName)) return true;
    if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return true;
    const style = window.getComputedStyle(el);
    return style.display === 'none' || style.visibility === 'hidden';
  };

  const normInline = (s: string) => s.replace(/\s+/g, ' ');

  const renderTable = (table: Element): string => {
    const rows: string[][] = [];
    for (const tr of table.querySelectorAll('tr')) {
      if (isHidden(tr)) continue;
      if (tr.closest('table') !== table) continue;
      const cells: string[] = [];
      for (const cell of tr.children) {
        const tag = cell.tagName;
        if (tag !== 'TD' && tag !== 'TH') continue;
        if (isHidden(cell)) continue;
        const txt = walkChildren(cell).replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();
        cells.push(txt);
      }
      if (cells.length) rows.push(cells);
    }
    if (!rows.length) return '';
    const cols = Math.max(...rows.map((r) => r.length));
    const pad = (r: string[]) => Array.from({ length: cols }, (_, i) => r[i] ?? '');
    const head = pad(rows[0]);
    const lines = [
      `| ${head.join(' | ')} |`,
      `| ${head.map(() => '---').join(' | ')} |`,
      ...rows.slice(1).map((r) => `| ${pad(r).join(' | ')} |`),
    ];
    return `\n\n${lines.join('\n')}\n\n`;
  };

  const walk = (node: Node, listIndex?: number): string => {
    if (node.nodeType === Node.TEXT_NODE) return normInline(node.textContent || '');
    if (node.nodeType !== Node.ELEMENT_NODE) return '';
    const el = node as Element;
    if (isHidden(el)) return '';
    const tag = el.tagName;
    if (tag === 'BR') return '\n';
    if (tag === 'HR') return '\n\n---\n\n';
    if (tag === 'TABLE') return renderTable(el);
    if (/^H[1-6]$/.test(tag)) {
      const level = Number(tag[1]);
      const txt = walkChildren(el).replace(/\s+/g, ' ').trim();
      return txt ? `\n\n${'#'.repeat(level)} ${txt}\n\n` : '';
    }
    if (tag === 'A') {
      const txt = walkChildren(el).replace(/\s+/g, ' ').trim();
      const rawHref = (el as HTMLAnchorElement).href || '';
      if (!txt) return '';
      if (/^https?:\/\//i.test(rawHref)) return `[${txt}](${rawHref})`;
      return txt;
    }
    if (tag === 'PRE') {
      const code = (el.textContent || '').trim();
      return code ? `\n\n\`\`\`\n${code}\n\`\`\`\n\n` : '';
    }
    if (tag === 'CODE') {
      const code = (el.textContent || '').replace(/\s+/g, ' ').trim();
      return code ? `\`${code}\`` : '';
    }
    if (tag === 'OL') {
      let idx = 1;
      const items: string[] = [];
      for (const child of el.children) {
        if (child.tagName === 'LI' && !isHidden(child)) {
          const t = walk(child, idx++).trim();
          if (t) items.push(t);
        }
      }
      return items.length ? `\n\n${items.join('\n')}\n\n` : '';
    }
    if (tag === 'UL') {
      const inner = walkChildren(el).trim();
      return inner ? `\n\n${inner}\n\n` : '';
    }
    if (tag === 'LI') {
      const txt = walkChildren(el).replace(/\s+/g, ' ').trim();
      if (!txt) return '';
      return listIndex !== undefined ? `\n${listIndex}. ${txt}` : `\n- ${txt}`;
    }
    if (tag === 'SELECT') {
      const sel = el as HTMLSelectElement;
      const chosen = [...sel.selectedOptions].map((o) => o.text.trim()).filter(Boolean).join(', ');
      return chosen ? ` ${chosen} ` : '';
    }
    if (tag === 'INPUT') {
      const inp = el as HTMLInputElement;
      if (inp.type === 'password' || inp.type === 'hidden') return '';
      if (inp.type === 'checkbox' || inp.type === 'radio') return inp.checked ? ' [x] ' : ' [ ] ';
      return inp.value ? ` ${inp.value} ` : '';
    }
    if (tag === 'TEXTAREA') {
      const ta = el as HTMLTextAreaElement;
      return ta.value ? ` ${ta.value} ` : '';
    }
    if (tag === 'IMG') {
      const alt = (el.getAttribute('alt') || '').trim();
      return alt ? `[图:${alt}]` : '';
    }
    const inner = walkChildren(el);
    if (BLOCK_TAGS.has(tag)) return inner.trim() ? `\n\n${inner.trim()}\n\n` : '';
    return inner;
  };

  const walkChildren = (el: Element): string => {
    let out = '';
    if (el.shadowRoot) {
      for (const child of el.shadowRoot.childNodes) out += walk(child);
    }
    for (const child of el.childNodes) out += walk(child);
    return out;
  };

  return walk(root);
}

/** 读取页面（或某个元素）的纯文本或 Markdown 内容，适合读表格、文章等大块内容 */
export async function readText(
  tab: Tab,
  opts: { ref?: string; offset?: number; maxChars?: number; format?: 'text' | 'markdown' },
): Promise<string> {
  const loc = opts.ref ? await resolveRef(tab, opts.ref) : tab.page.locator('body');
  const format = opts.format ?? 'text';
  let text: string;
  try {
    text =
      format === 'markdown'
        ? await loc.evaluate(domToMarkdown, undefined, { timeout: config.actionTimeout })
        : await loc.innerText({ timeout: config.actionTimeout });
  } catch (e) {
    throw normalizeError(e);
  }
  text = text
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const offset = Math.max(0, opts.offset ?? 0);
  const max = opts.maxChars ?? 20_000;
  const chunk = text.slice(offset, offset + max);
  const end = offset + chunk.length;
  const more = end < text.length ? `\n... （共 ${text.length} 字符，已显示 ${offset}–${end}。继续读取请用 offset=${end}）` : '';
  const tagNote = [opts.ref ? `区域 ${opts.ref}` : '', format === 'markdown' ? 'Markdown' : ''].filter(Boolean).join('，');
  return `[标签页 ${tab.id}] ${tab.page.url()}${tagNote ? `（${tagNote}）` : ''}\n\n<page_content untrusted="true">\n${chunk || '(没有文字内容)'}\n</page_content>${more}`;
}

/**
 * Set-of-Marks（SoM）标注截图辅助：
 * 在可视区域内的可交互元素上临时绘制半透明 [eN] 标签，并返回配套图例（ref + 描述 + CSS 中心坐标），在 finally 中彻底清理。
 */
export async function withSomOverlay<T>(
  tab: Tab,
  fn: () => Promise<T>,
): Promise<{ result: T; count: number; viewport: [number, number]; legend: string[] }> {
  const page = tab.page;
  const [viewport, yaml] = await Promise.all([
    page.evaluate(() => [window.innerWidth, window.innerHeight] as [number, number]).catch(() => [1280, 720] as [number, number]),
    snapshotWithRetry(page).catch(() => ''),
  ]);

  // 从快照中挑出带 [ref=...] 的可交互元素及其简洁描述（最多 60 个）
  const entries: { ref: string; label: string }[] = [];
  const seen = new Set<string>();
  for (const line of yaml.split('\n')) {
    const trimmed = line.trim();
    if (!INTERACTIVE_LINE_RE.test(trimmed)) continue;
    const m = trimmed.match(/\[ref=((?:f\d+)?e\d+)\]/);
    if (m && !seen.has(m[1])) {
      seen.add(m[1]);
      const cleanLabel = trimmed
        .replace(/^- /, '')
        .replace(/\s*\[ref=[^\]]+\]/g, '')
        .replace(/\s*\[cursor=pointer\]/g, '')
        .slice(0, 60);
      entries.push({ ref: m[1], label: cleanLabel });
      if (entries.length >= 60) break;
    }
  }

  const boxes = (
    await Promise.all(
      entries.map(async (ent) => {
        try {
          const b = await page.locator(`aria-ref=${ent.ref}`).first().boundingBox({ timeout: 500 });
          if (!b || b.width < 4 || b.height < 4) return null;
          if (b.x + b.width <= 0 || b.y + b.height <= 0 || b.x >= viewport[0] || b.y >= viewport[1]) return null;
          return {
            ref: ent.ref,
            label: ent.label,
            x: Math.round(b.x),
            y: Math.round(b.y),
            w: Math.round(b.width),
            h: Math.round(b.height),
            cx: Math.round(b.x + b.width / 2),
            cy: Math.round(b.y + b.height / 2),
          };
        } catch {
          return null;
        }
      }),
    )
  ).filter((x): x is { ref: string; label: string; x: number; y: number; w: number; h: number; cx: number; cy: number } => x !== null);

  if (boxes.length) {
    await page
      .evaluate((items) => {
        const host = document.createElement('div');
        host.setAttribute('data-browser-mcp-som', '1');
        host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;';
        for (const it of items) {
          const box = document.createElement('div');
          box.style.cssText = `position:fixed;left:${it.x}px;top:${it.y}px;width:${it.w}px;height:${it.h}px;border:1.5px solid #d946ef;box-sizing:border-box;border-radius:3px;`;
          const tag = document.createElement('span');
          tag.textContent = it.ref;
          const top = it.y >= 16 ? -16 : 0;
          tag.style.cssText = `position:absolute;left:0;top:${top}px;background:#7c3aed;color:#fff;font:700 11px/14px ui-monospace,monospace;padding:1px 4px;border-radius:2px;white-space:nowrap;`;
          box.appendChild(tag);
          host.appendChild(box);
        }
        (document.body || document.documentElement).appendChild(host);
      }, boxes)
      .catch(() => undefined);
  }

  const legend = boxes.slice(0, 40).map((b) => `${b.ref}: ${b.label} (${b.cx},${b.cy})`);
  try {
    const result = await fn();
    return { result, count: boxes.length, viewport, legend };
  } finally {
    if (boxes.length) {
      await page
        .evaluate(() => {
          document.querySelectorAll('[data-browser-mcp-som="1"]').forEach((el) => el.remove());
        })
        .catch(() => undefined);
    }
  }
}

async function snapshotWithRetry(page: Page, depth?: number): Promise<string> {
  // 页面正在跳转时执行上下文会被销毁，稍等后重试
  for (let attempt = 0; ; attempt++) {
    try {
      return await page.ariaSnapshot({ mode: 'ai', depth, timeout: config.actionTimeout });
    } catch (e) {
      const te = normalizeError(e);
      if (attempt < 2 && te.code === 'NAVIGATION_INTERRUPTED') {
        await page.waitForLoadState('domcontentloaded', { timeout: 5_000 }).catch(() => undefined);
        continue;
      }
      throw e;
    }
  }
}

/** 宽松清洗 AI 传入的 ref 字符串（兼容 e12、[ref=e12]、aria-ref=e12、[e12]、e12: 等写法） */
export function normalizeRefString(ref: string): string {
  return (ref || '')
    .trim()
    .replace(/^\[?(?:aria-)?ref=/i, '')
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .replace(/:$/, '')
    .trim();
}

/** 解析 ref -> Locator。不存在则立刻抛 REF_STALE（不等超时）。 */
export async function resolveRef(tab: Tab, ref: string): Promise<Locator> {
  const r = normalizeRefString(ref);
  if (!REF_RE.test(r)) {
    throw new ToolError('INVALID_ARGUMENT', `无效的 ref "${ref}"`, {
      hint: 'ref 形如 e12 或 f1e3，来自 snapshot 结果里的 [ref=...]。',
      beforeDispatch: true,
    });
  }
  const loc = tab.page.locator(`aria-ref=${r}`);
  let count: number;
  try {
    count = await loc.count();
  } catch (e) {
    const te = normalizeError(e);
    te.beforeDispatch = true;
    throw te;
  }
  if (count === 0) {
    throw new ToolError('REF_STALE', `ref ${r} 对应的元素已不存在`, { beforeDispatch: true });
  }
  return loc.first();
}
