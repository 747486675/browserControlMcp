import { existsSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import type { Locator } from 'playwright-core';
import { z } from 'zod';
import { config } from '../config.js';
import { resolveRef } from '../browser/snapshot.js';
import type { Tab } from '../browser/tabs.js';
import { ToolError } from '../core/errors.js';
import { run } from '../core/executor.js';
import { guard, guardBatchForm, type ElementMeta } from '../safety/policy.js';
import { defineTool } from './types.js';

const refArg = z.string().describe('目标元素的 ref（来自 snapshot，如 e12）');
const elementArg = z.string().optional().describe('元素的简短描述（用于日志和确认弹窗说明，方便用户看懂意图）');
const snapshotArg = z
  .enum(['auto', 'full', 'diff', 'none'])
  .optional()
  .describe('操作后返回的快照模式：auto（默认，大页小变更返回增量 Diff）、full 完整、diff 强制增量、none 不附带');

async function fillText(
  tab: Tab,
  loc: Locator,
  text: string,
  opts: { clear: boolean; slowly: boolean; meta?: ElementMeta | null },
): Promise<void> {
  const isCustomEditable = opts.meta
    ? opts.meta.isContentEditable || (opts.meta.tag !== 'input' && opts.meta.tag !== 'textarea')
    : await loc
        .evaluate((el) => {
          const tag = el.tagName.toLowerCase();
          return (el as HTMLElement).isContentEditable || (tag !== 'input' && tag !== 'textarea');
        }, undefined, { timeout: 2_000 })
        .catch(() => false);

  if (!isCustomEditable && opts.clear) {
    if (opts.slowly) {
      await loc.fill('', { timeout: config.actionTimeout });
      await loc.pressSequentially(text, { delay: 40, timeout: config.actionTimeout + text.length * 100 });
    } else {
      await loc.fill(text, { timeout: config.actionTimeout });
    }
    return;
  }

  // contenteditable 富文本或追加模式（clear=false）
  await loc.click({ timeout: config.actionTimeout });
  if (opts.clear) {
    const selectAll = process.platform === 'darwin' ? 'Meta+A' : 'Control+A';
    await tab.page.keyboard.press(selectAll);
    await tab.page.keyboard.press('Backspace');
  } else if (!isCustomEditable) {
    await loc
      .evaluate((el) => {
        const inp = el as HTMLInputElement;
        if (typeof inp.value === 'string' && typeof inp.setSelectionRange === 'function') {
          try {
            inp.setSelectionRange(inp.value.length, inp.value.length);
          } catch {
            /* number/email 等类型不支持 setSelectionRange */
          }
        }
      })
      .catch(() => undefined);
  } else {
    await loc
      .evaluate((el) => {
        const sel = window.getSelection();
        if (!sel) return;
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      })
      .catch(() => undefined);
  }

  if (opts.slowly) {
    await loc.pressSequentially(text, { delay: 40, timeout: config.actionTimeout + text.length * 100 });
  } else {
    await tab.page.keyboard.insertText(text);
  }
}

/** 同时兼容原生 <select> 与现代 UI 库自定义下拉框（role="combobox" / role="listbox"） */
async function selectDropdownOption(
  tab: Tab,
  loc: Locator,
  values: string[],
  meta?: ElementMeta | null,
): Promise<string[]> {
  const isNativeSelect = meta ? meta.tag === 'select' : await loc.evaluate((el) => el.tagName.toLowerCase() === 'select', undefined, { timeout: 2_000 }).catch(() => true);
  if (isNativeSelect) {
    return loc.selectOption(values, { timeout: config.actionTimeout });
  }
  // 非原生 <select>：先点击展开，再匹配可见的 [role="option"] / [role="menuitem"]
  await loc.click({ timeout: config.actionTimeout });
  const chosen: string[] = [];
  const optionPool = tab.page.locator('[role="option"], [role="menuitem"]').filter({ visible: true });
  for (const val of values) {
    const exact = optionPool.getByText(val, { exact: true }).first();
    const fuzzy = optionPool.getByText(val).first();
    let target: Locator | null = null;
    try {
      await exact.waitFor({ state: 'visible', timeout: 1_200 });
      target = exact;
    } catch {
      try {
        await fuzzy.waitFor({ state: 'visible', timeout: 800 });
        target = fuzzy;
      } catch {
        target = null;
      }
    }
    if (!target) {
      throw new ToolError(
        'ELEMENT_NOT_INTERACTABLE',
        `目标不是原生 <select>，已点击展开下拉框，但未找到匹配「${val}」的选项`,
        { hint: '请直接从下方最新可交互快照里 click 对应选项的 ref。' },
      );
    }
    await target.click({ timeout: config.actionTimeout });
    chosen.push(val);
  }
  return chosen;
}

export const click = defineTool({
  name: 'click',
  description: '点击元素。会自动滚动到可见并等待元素可点击。默认按 auto 模式返回点击后的页面快照（大页小变更自动返回增量 Diff）和事件。',
  schema: {
    ref: refArg,
    element: elementArg,
    button: z.enum(['left', 'right', 'middle']).optional(),
    doubleClick: z.boolean().optional(),
    modifiers: z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift'])).optional().describe('按住的修饰键'),
    snapshot: snapshotArg,
  },
  destructive: true,
  handler: ({ ref, element, button, doubleClick, modifiers, snapshot }) =>
    run(
      { name: `click ${ref}`, snapshotAfter: snapshot ?? 'auto', trackStuckKey: `click:${ref}` },
      async ({ tab, signal, withPausedTimeout }) => {
        const loc = await resolveRef(tab, ref);
        await guard({ action: 'click', tab, locator: loc, elementDesc: element, signal, withPausedTimeout });
        if (signal.aborted) throw signal.reason;
        const opts = { button, modifiers, timeout: config.actionTimeout };
        if (doubleClick) await loc.dblclick(opts);
        else await loc.click(opts);
        return { text: `已${doubleClick ? '双击' : '点击'} ${ref}` };
      },
    ),
});

export const type = defineTool({
  name: 'type',
  description:
    '在输入框或富文本编辑器（contenteditable）中输入文字。默认清空后填入；clear=false 时在末尾追加；slowly=true 时逐字输入（适合搜索联想）；submit=true 时输入后按回车。',
  schema: {
    ref: refArg,
    element: elementArg,
    text: z.string().describe('要输入的文字'),
    clear: z.boolean().optional().describe('输入前是否清空原内容，默认 true；设为 false 追加输入'),
    submit: z.boolean().optional().describe('输入后按 Enter'),
    slowly: z.boolean().optional().describe('逐字输入'),
    snapshot: snapshotArg,
  },
  destructive: true,
  handler: ({ ref, element, text, clear, submit, slowly, snapshot }) =>
    run(
      { name: `type ${ref}`, settle: submit ? true : 'fast', snapshotAfter: snapshot ?? 'auto' },
      async ({ tab, signal, withPausedTimeout }) => {
        const loc = await resolveRef(tab, ref);
        const { isSecret, meta } = await guard({
          action: 'type',
          tab,
          locator: loc,
          elementDesc: element,
          value: text,
          submit,
          signal,
          withPausedTimeout,
        });
        if (signal.aborted) throw signal.reason;
        await fillText(tab, loc, text, { clear: clear !== false, slowly: !!slowly, meta });
        if (submit) await loc.press('Enter', { timeout: config.actionTimeout });
        const shown = isSecret
          ? '•'.repeat(Math.min(text.length, 8)) || '(空)'
          : JSON.stringify(text.length > 50 ? text.slice(0, 50) + '…' : text);
        return { text: `已在 ${ref} ${clear === false ? '追加' : '输入'} ${shown}${submit ? ' 并回车' : ''}` };
      },
    ),
});

export const fillForm = defineTool({
  name: 'fill_form',
  description:
    '批量填写多个表单字段（文本框、富文本、下拉框、复选框/单选框），一次调用完成并只返回一次快照，大幅减少往返与 Token 消耗。可选附带 submitRef 填完直接提交。',
  schema: {
    fields: z
      .array(
        z.object({
          ref: refArg,
          value: z.union([z.string(), z.boolean(), z.array(z.string())]).describe('文本输入传字符串；复选框传布尔值；下拉框传字符串或字符串数组'),
          kind: z.enum(['auto', 'text', 'select', 'check', 'slowly']).optional().describe('操作类型，默认 auto 按元素自动判断'),
          clear: z.boolean().optional().describe('文本输入前是否清空，默认 true'),
          element: elementArg,
        }),
      )
      .min(1)
      .max(30),
    submitRef: z.string().optional().describe('全部填完后顺便点击的提交按钮 ref（可选）'),
    snapshot: snapshotArg,
  },
  destructive: true,
  handler: ({ fields, submitRef, snapshot }) =>
    run(
      { name: `fill_form (${fields.length})`, settle: submitRef ? true : 'fast', snapshotAfter: snapshot ?? 'auto' },
      async ({ tab, signal, withPausedTimeout }) => {
        const resolved = await Promise.all(
          fields.map(async (f) => ({
            ...f,
            locator: await resolveRef(tab, f.ref),
            displayValue: Array.isArray(f.value) ? f.value.join(', ') : String(f.value),
          })),
        );
        const submitLocator = submitRef ? await resolveRef(tab, submitRef) : undefined;

        const { secretFlags, metas } = await guardBatchForm({
          tab,
          fields: resolved.map((f) => ({
            ref: f.ref,
            locator: f.locator,
            value: f.displayValue,
            elementDesc: f.element,
          })),
          submitLocator,
          signal,
          withPausedTimeout,
        });
        if (signal.aborted) throw signal.reason;

        const done: string[] = [];
        for (let i = 0; i < resolved.length; i++) {
          if (signal.aborted) throw signal.reason;
          const f = resolved[i];
          const meta = metas[i];
          try {
            let kind = f.kind ?? 'auto';
            if (kind === 'auto') {
              if (typeof f.value === 'boolean') {
                kind = 'check';
              } else if (Array.isArray(f.value)) {
                kind = 'select';
              } else if (meta) {
                if (meta.tag === 'select' || meta.role === 'combobox') kind = 'select';
                else if (meta.tag === 'input' && (meta.type === 'checkbox' || meta.type === 'radio')) kind = 'check';
                else kind = 'text';
              } else {
                kind = 'text';
              }
            }

            if (kind === 'select') {
              const vals = Array.isArray(f.value) ? f.value : [String(f.value)];
              await selectDropdownOption(tab, f.locator, vals, meta);
            } else if (kind === 'check') {
              const want = typeof f.value === 'boolean' ? f.value : f.value !== 'false' && f.value !== '0' && f.value !== '';
              if (want) await f.locator.check({ timeout: config.actionTimeout });
              else await f.locator.uncheck({ timeout: config.actionTimeout });
            } else {
              await fillText(tab, f.locator, String(f.value), { clear: f.clear !== false, slowly: kind === 'slowly', meta });
            }
            const shown = secretFlags[i] ? '••••' : f.displayValue.slice(0, 30);
            done.push(`${f.ref}=${shown}`);
          } catch (e) {
            const msg = (e as Error).message.split('\n')[0];
            throw new ToolError(
              'UNKNOWN',
              `批量填表在第 ${i + 1}/${resolved.length} 项（${f.ref}）失败：${msg}（前 ${done.length} 项已完成：${done.join(', ') || '无'}）`,
              { cause: e },
            );
          }
        }

        if (submitLocator && submitRef) {
          if (signal.aborted) throw signal.reason;
          await submitLocator.click({ timeout: config.actionTimeout });
          done.push(`已点击提交 ${submitRef}`);
        }
        return { text: `批量填表完成（${done.length} 项）：${done.join('；')}` };
      },
    ),
});

export const pressKey = defineTool({
  name: 'press_key',
  description: '在当前页面按键，如 Enter、Escape、Tab、ArrowDown、PageDown，或组合键 Control+A。',
  schema: {
    key: z.string().describe('按键名，参见 Playwright keyboard.press 的写法'),
    snapshot: snapshotArg,
  },
  destructive: true,
  handler: ({ key, snapshot }) =>
    run(
      { name: `press ${key}`, snapshotAfter: snapshot ?? 'auto', trackStuckKey: `press:${key}` },
      async ({ tab, signal, withPausedTimeout }) => {
        await guard({ action: 'press_key', tab, key, signal, withPausedTimeout });
        if (signal.aborted) throw signal.reason;
        await tab.page.keyboard.press(key);
        return { text: `已按下 ${key}` };
      },
    ),
});

export const selectOption = defineTool({
  name: 'select_option',
  description: '在下拉框中选择选项。原生 <select> 可按 value 或显示文字选择；现代前端自定义下拉框（role="combobox"）会自动点击展开并按选项文字点击。',
  schema: {
    ref: refArg,
    element: elementArg,
    values: z.array(z.string()).min(1).describe('要选中的选项（value 或显示文字）'),
    snapshot: snapshotArg,
  },
  destructive: true,
  handler: ({ ref, element, values, snapshot }) =>
    run(
      { name: `select ${ref}`, settle: 'fast', snapshotAfter: snapshot ?? 'auto', trackStuckKey: `select:${ref}:${values.join(',')}` },
      async ({ tab, signal, withPausedTimeout }) => {
        const loc = await resolveRef(tab, ref);
        const { meta } = await guard({
          action: 'select_option',
          tab,
          locator: loc,
          elementDesc: element,
          value: values.join(', '),
          signal,
          withPausedTimeout,
        });
        if (signal.aborted) throw signal.reason;
        const chosen = await selectDropdownOption(tab, loc, values, meta);
        return { text: `已选择 ${chosen.join(', ')}` };
      },
    ),
});

export const uploadFile = defineTool({
  name: 'upload_file',
  description:
    '为文件上传控件（<input type="file">）或触发文件选择器的上传按钮选择本地文件。插件模式下始终需要用户在浏览器里确认要上传的文件路径。',
  schema: {
    ref: refArg,
    element: elementArg,
    paths: z.array(z.string().min(1)).min(1).max(20).describe('要上传的本地文件路径列表（建议使用绝对路径）'),
    snapshot: snapshotArg,
  },
  destructive: true,
  handler: ({ ref, element, paths, snapshot }) =>
    run(
      { name: `upload ${ref}`, settle: 'fast', snapshotAfter: snapshot ?? 'auto' },
      async ({ tab, signal, withPausedTimeout }) => {
        const resolved = paths.map((p) => resolve(p.trim()));
        for (const p of resolved) {
          if (!existsSync(p)) {
            throw new ToolError('INVALID_ARGUMENT', `待上传的文件不存在：${p}`, { beforeDispatch: true });
          }
          if (!statSync(p).isFile()) {
            throw new ToolError('INVALID_ARGUMENT', `路径不是普通文件（不能上传目录）：${p}`, { beforeDispatch: true });
          }
        }
        const loc = await resolveRef(tab, ref);
        const { meta } = await guard({
          action: 'upload_file',
          tab,
          locator: loc,
          elementDesc: element,
          value: resolved.join(', '),
          signal,
          withPausedTimeout,
        });
        if (signal.aborted) throw signal.reason;

        const isFileInput = meta
          ? meta.tag === 'input' && meta.type === 'file'
          : await loc
              .evaluate((el) => el.tagName.toLowerCase() === 'input' && (el.getAttribute('type') || '').toLowerCase() === 'file', undefined, { timeout: 2_000 })
              .catch(() => false);
        if (signal.aborted) throw signal.reason;

        if (isFileInput) {
          await loc.setInputFiles(resolved, { timeout: config.actionTimeout });
        } else {
          const chooserPromise = tab.page.waitForEvent('filechooser', { timeout: config.actionTimeout });
          chooserPromise.catch(() => undefined);
          await loc.click({ timeout: config.actionTimeout });
          const chooser = await chooserPromise;
          await chooser.setFiles(resolved);
        }
        return { text: `已为 ${ref} 选择上传文件：${resolved.map((p) => basename(p)).join(', ')}` };
      },
    ),
});

export const drag = defineTool({
  name: 'drag',
  description: '拖拽元素到另一个元素（toRef）或相对像素偏移（offsetX/offsetY），适合看板排序、滑块、调整列宽等场景。',
  schema: {
    fromRef: z.string().describe('拖拽起点元素的 ref'),
    toRef: z.string().optional().describe('拖拽目标元素的 ref（与 offsetX/offsetY 二选一）'),
    offsetX: z.number().int().min(-3000).max(3000).optional().describe('相对起点的水平拖动像素'),
    offsetY: z.number().int().min(-3000).max(3000).optional().describe('相对起点的垂直拖动像素'),
    element: elementArg,
    snapshot: snapshotArg,
  },
  destructive: true,
  handler: ({ fromRef, toRef, offsetX, offsetY, element, snapshot }) =>
    run(
      { name: `drag ${fromRef}`, snapshotAfter: snapshot ?? 'auto', trackStuckKey: `drag:${fromRef}:${toRef ?? `${offsetX ?? 0},${offsetY ?? 0}`}` },
      async ({ tab, signal, withPausedTimeout }) => {
        if (!toRef && offsetX === undefined && offsetY === undefined) {
          throw new ToolError('INVALID_ARGUMENT', 'drag 需要提供 toRef 或 offsetX/offsetY', { beforeDispatch: true });
        }
        const fromLoc = await resolveRef(tab, fromRef);
        const toLoc = toRef ? await resolveRef(tab, toRef) : undefined;
        await guard({
          action: 'drag',
          tab,
          locator: fromLoc,
          elementDesc: element,
          value: toRef ? `拖到 ${toRef}` : `偏移 (${offsetX ?? 0}, ${offsetY ?? 0})`,
          signal,
          withPausedTimeout,
        });
        if (signal.aborted) throw signal.reason;

        await fromLoc.scrollIntoViewIfNeeded({ timeout: config.actionTimeout });
        const fromBox = await fromLoc.boundingBox({ timeout: config.actionTimeout });
        if (!fromBox) throw new ToolError('ELEMENT_NOT_INTERACTABLE', `起点元素 ${fromRef} 不可见或没有尺寸`);
        const sx = fromBox.x + fromBox.width / 2;
        const sy = fromBox.y + fromBox.height / 2;

        let tx = sx + (offsetX ?? 0);
        let ty = sy + (offsetY ?? 0);
        if (toLoc) {
          await toLoc.scrollIntoViewIfNeeded({ timeout: config.actionTimeout });
          const toBox = await toLoc.boundingBox({ timeout: config.actionTimeout });
          if (!toBox) throw new ToolError('ELEMENT_NOT_INTERACTABLE', `目标元素 ${toRef} 不可见或没有尺寸`);
          tx = toBox.x + toBox.width / 2;
          ty = toBox.y + toBox.height / 2;
        }

        await tab.page.mouse.move(sx, sy);
        await tab.page.mouse.down();
        await tab.page.mouse.move(tx, ty, { steps: 10 });
        await tab.page.mouse.up();
        return { text: toRef ? `已将 ${fromRef} 拖拽到 ${toRef}` : `已将 ${fromRef} 拖拽偏移 (${offsetX ?? 0}, ${offsetY ?? 0})px` };
      },
    ),
});

export const clickAt = defineTool({
  name: 'click_at',
  description:
    '按视口坐标（CSS 像素，与 screenshot 返回的视口宽高一致）点击。仅作为 snapshot/find 找不到元素时的兜底（如 Canvas、地图、无语义图标）；常规元素请优先用 click(ref)。',
  schema: {
    x: z.number().min(0).describe('横坐标（视口 CSS 像素）'),
    y: z.number().min(0).describe('纵坐标（视口 CSS 像素）'),
    element: z.string().min(1).describe('打算点击的目标描述（必填，用于审计与确认弹窗展示）'),
    button: z.enum(['left', 'right', 'middle']).optional(),
    doubleClick: z.boolean().optional(),
    modifiers: z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift'])).optional(),
    snapshot: snapshotArg,
  },
  destructive: true,
  handler: ({ x, y, element, button, doubleClick, modifiers, snapshot }) =>
    run(
      { name: `click_at (${Math.round(x)},${Math.round(y)})`, snapshotAfter: snapshot ?? 'auto', trackStuckKey: `click_at:${Math.round(x)},${Math.round(y)}` },
      async ({ tab, signal, withPausedTimeout }) => {
        const [vw, vh] = await tab.page
          .evaluate(() => [window.innerWidth, window.innerHeight] as [number, number])
          .catch(() => [Infinity, Infinity] as [number, number]);
        if (x > vw || y > vh) {
          throw new ToolError(
            'INVALID_ARGUMENT',
            `坐标 (${Math.round(x)}, ${Math.round(y)}) 超出当前视口范围 (${vw}x${vh})`,
            { hint: '请先滚动页面，或参照 screenshot 返回的 1:1 CSS 像素尺寸重新定位坐标。', beforeDispatch: true },
          );
        }
        await guard({
          action: 'click_at',
          tab,
          point: { x, y },
          elementDesc: element,
          signal,
          withPausedTimeout,
        });
        if (signal.aborted) throw signal.reason;
        const mods = modifiers ?? [];
        for (const m of mods) await tab.page.keyboard.down(m);
        try {
          if (doubleClick) await tab.page.mouse.dblclick(x, y, { button });
          else await tab.page.mouse.click(x, y, { button });
        } finally {
          for (const m of [...mods].reverse()) await tab.page.keyboard.up(m).catch(() => undefined);
        }
        return { text: `已在坐标 (${Math.round(x)}, ${Math.round(y)}) ${doubleClick ? '双击' : '点击'}（${element}）` };
      },
    ),
});

export const hover = defineTool({
  name: 'hover',
  description: '鼠标悬停到元素上（用于展开悬停菜单等）。',
  schema: { ref: refArg, element: elementArg, snapshot: snapshotArg },
  destructive: false,
  idempotent: true,
  handler: ({ ref, snapshot }) =>
    run({ name: `hover ${ref}`, settle: 'fast', snapshotAfter: snapshot ?? 'auto' }, async ({ tab }) => {
      const loc = await resolveRef(tab, ref);
      await loc.hover({ timeout: config.actionTimeout });
      return { text: `已悬停 ${ref}` };
    }),
});

export const scroll = defineTool({
  name: 'scroll',
  description:
    '滚动页面或内部滚动容器。只传 ref 时把该元素滚入视口；同时传 ref 和 direction（或 mode="within"）时在该容器内部滚动；不传 ref 时滚动整页。结果会报告当前滚动进度和是否到底。',
  schema: {
    ref: z.string().optional(),
    direction: z.enum(['down', 'up', 'left', 'right']).optional(),
    amount: z.number().int().positive().optional(),
    mode: z.enum(['into_view', 'within']).optional().describe('配合 ref 使用：into_view 滚入视口，within 在容器内部滚动'),
    snapshot: snapshotArg,
  },
  destructive: false,
  handler: ({ ref, direction, amount, mode, snapshot }) =>
    run(
      {
        name: 'scroll',
        settle: 'fast',
        snapshotAfter: snapshot ?? 'auto',
        trackStuckKey: `scroll:${ref ?? 'page'}:${direction ?? 'into_view'}`,
      },
      async ({ tab }) => {
        const effectiveMode = mode ?? (ref && !direction ? 'into_view' : 'within');
        if (ref && effectiveMode === 'into_view') {
          const loc = await resolveRef(tab, ref);
          await loc.scrollIntoViewIfNeeded({ timeout: config.actionTimeout });
          return { text: `已滚动到 ${ref}` };
        }

        const dir = direction ?? 'down';
        const dirZh = { down: '下', up: '上', left: '左', right: '右' }[dir];
        const horizontal = dir === 'left' || dir === 'right';

        if (ref) {
          const loc = await resolveRef(tab, ref);
          await loc.scrollIntoViewIfNeeded({ timeout: config.actionTimeout }).catch(() => undefined);
          // 定位元素自身或最近的可滚动祖先，并在其内部滚动
          const res = await loc.evaluate(
            (el, params: { dir: string; amount?: number; horizontal: boolean }) => {
              const findScrollable = (start: Element): Element => {
                let cur: Element | null = start;
                while (cur && cur !== document.body && cur !== document.documentElement) {
                  const st = getComputedStyle(cur);
                  const ov = params.horizontal ? st.overflowX : st.overflowY;
                  const max = params.horizontal ? cur.scrollWidth - cur.clientWidth : cur.scrollHeight - cur.clientHeight;
                  if (max > 2 && /(auto|scroll|overlay)/.test(ov)) return cur;
                  cur = cur.parentElement;
                }
                return start;
              };
              const box = findScrollable(el);
              const client = params.horizontal ? box.clientWidth : box.clientHeight;
              const maxScroll = Math.max(0, params.horizontal ? box.scrollWidth - box.clientWidth : box.scrollHeight - box.clientHeight);
              const px = params.amount ?? Math.max(120, Math.round((client || 600) * 0.8));
              const before = params.horizontal ? box.scrollLeft : box.scrollTop;
              const delta = params.dir === 'up' || params.dir === 'left' ? -px : px;
              box.scrollBy(params.horizontal ? delta : 0, params.horizontal ? 0 : delta);
              const after = params.horizontal ? box.scrollLeft : box.scrollTop;
              const rect = box.getBoundingClientRect();
              return {
                before,
                after,
                maxScroll,
                px,
                cx: Math.round(rect.left + rect.width / 2),
                cy: Math.round(rect.top + rect.height / 2),
              };
            },
            { dir, amount, horizontal },
            { timeout: config.actionTimeout },
          );
          const moved = Math.abs(Math.round(res.after - res.before));
          const pct = res.maxScroll > 0 ? Math.min(100, Math.round((res.after / res.maxScroll) * 100)) : 100;
          const atEdge =
            dir === 'down' || dir === 'right'
              ? res.after >= res.maxScroll - 2
              : res.after <= 2;
          const edgeNote = atEdge ? (dir === 'down' ? '，已到底部' : dir === 'up' ? '，已到顶部' : '，已到边界') : '，尚未到底';
          return { text: `已在容器 ${ref} 内向${dirZh}滚动 ${moved}px（进度 ${pct}%${edgeNote}）` };
        }

        const metricsBefore = await tab.page
          .evaluate((horiz: boolean) => {
            const se = document.scrollingElement || document.documentElement;
            const max = Math.max(0, horiz ? se.scrollWidth - window.innerWidth : se.scrollHeight - window.innerHeight);
            const pos = horiz ? window.scrollX : window.scrollY;
            return { vw: window.innerWidth, vh: window.innerHeight, pos, max };
          }, horizontal)
          .catch(() => ({ vw: 1200, vh: 800, pos: 0, max: 0 }));
        const px = amount ?? Math.round((horizontal ? metricsBefore.vw : metricsBefore.vh) * 0.8);
        const dx = dir === 'left' ? -px : dir === 'right' ? px : 0;
        const dy = dir === 'up' ? -px : dir === 'down' ? px : 0;

        // 鼠标先移至视口中心，避免停在固定顶栏上滚不动
        await tab.page.mouse.move(Math.round(metricsBefore.vw / 2), Math.round(metricsBefore.vh / 2));
        await tab.page.mouse.wheel(dx, dy);
        await new Promise((r) => setTimeout(r, 100));

        let posAfter = await tab.page
          .evaluate((horiz: boolean) => (horiz ? window.scrollX : window.scrollY), horizontal)
          .catch(() => metricsBefore.pos);
        if (Math.abs(posAfter - metricsBefore.pos) < 1 && metricsBefore.max > 0) {
          await tab.page.evaluate(([x, y]: [number, number]) => window.scrollBy(x, y), [dx, dy] as [number, number]).catch(() => undefined);
          posAfter = await tab.page
            .evaluate((horiz: boolean) => (horiz ? window.scrollX : window.scrollY), horizontal)
            .catch(() => posAfter);
        }

        const pct = metricsBefore.max > 0 ? Math.min(100, Math.round((posAfter / metricsBefore.max) * 100)) : 100;
        const atEdge =
          dir === 'down' || dir === 'right'
            ? posAfter >= metricsBefore.max - 2
            : posAfter <= 2;
        const edgeNote = metricsBefore.max > 0 ? `（页面进度 ${pct}%${atEdge ? '，已到边界' : ''}）` : '';
        return { text: `已向${dirZh}滚动 ${px}px${edgeNote}` };
      },
    ),
});

export const waitFor = defineTool({
  name: 'wait_for',
  description: '等待条件满足：文字出现（text）、文字消失（textGone）、网址包含片段（urlIncludes）、网络彻底空闲（networkIdle），或等待若干毫秒（ms）。',
  schema: {
    text: z.string().optional(),
    textGone: z.string().optional(),
    urlIncludes: z.string().optional().describe('等待当前网址包含该子串（适合等登录回调/跳转）'),
    networkIdle: z.boolean().optional().describe('等待所有进行中的网络请求结束并保持空闲 500ms'),
    ms: z.number().int().positive().max(30_000).optional(),
    timeout: z.number().int().positive().max(55_000).optional().describe('最长等待毫秒数，默认 15000'),
    snapshot: snapshotArg,
  },
  readOnly: true,
  idempotent: true,
  handler: ({ text, textGone, urlIncludes, networkIdle, ms, timeout, snapshot }) =>
    run({ name: 'wait_for', idempotent: true, settle: urlIncludes ? 'fast' : false, snapshotAfter: snapshot ?? 'auto' }, async ({ tab }) => {
      const t = timeout ?? 15_000;
      if (!text && !textGone && !urlIncludes && !networkIdle && !ms) {
        throw new ToolError('INVALID_ARGUMENT', '需要提供 text、textGone、urlIncludes、networkIdle 或 ms 之一');
      }
      if (ms) await tab.page.waitForTimeout(ms);
      if (urlIncludes) {
        await tab.page.waitForURL((u) => u.toString().includes(urlIncludes), { timeout: t }).catch((e) => {
          throw new ToolError('TIMEOUT', `等待网址包含「${urlIncludes}」超时（${t}ms），当前网址为 ${tab.page.url()}`, { cause: e });
        });
      }
      if (text) {
        await tab.page
          .getByText(text)
          .filter({ visible: true })
          .first()
          .waitFor({ state: 'visible', timeout: t })
          .catch((e) => {
            throw new ToolError('TIMEOUT', `等待页面出现可见文字「${text}」超时（${t}ms）`, { cause: e });
          });
      }
      if (textGone) {
        await tab.page
          .getByText(textGone)
          .filter({ visible: true })
          .first()
          .waitFor({ state: 'hidden', timeout: t })
          .catch((e) => {
            throw new ToolError('TIMEOUT', `等待页面文字「${textGone}」消失超时（${t}ms）`, { cause: e });
          });
      }
      if (networkIdle) {
        const deadline = Date.now() + t;
        while (Date.now() < deadline) {
          if (tab.closed) throw new ToolError('TAB_CLOSED', `标签页 ${tab.id} 已关闭`);
          if (tab.pendingRequests() === 0 && Date.now() - tab.lastNetActivity >= 500) break;
          await new Promise((r) => setTimeout(r, 80));
        }
        if (Date.now() >= deadline && tab.pendingRequests() > 0) {
          throw new ToolError('TIMEOUT', `等待网络空闲超时（${t}ms），仍有 ${tab.pendingRequests()} 个请求未结束`);
        }
      }
      const notes = [
        text ? `已出现「${text}」` : '',
        textGone ? `「${textGone}」已消失` : '',
        urlIncludes ? `网址已包含「${urlIncludes}」` : '',
        networkIdle ? '网络已空闲' : '',
        ms ? `${ms}ms` : '',
      ].filter(Boolean);
      return { text: `等待完成（${notes.join('，')}）` };
    }),
});
