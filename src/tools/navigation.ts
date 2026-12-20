import { z } from 'zod';
import { config } from '../config.js';
import { session } from '../browser/session.js';
import { findInSnapshot, readText, takeSnapshot, withSomOverlay } from '../browser/snapshot.js';
import { ToolError } from '../core/errors.js';
import { run } from '../core/executor.js';
import { audit } from '../safety/audit.js';
import { defineTool } from './types.js';

const tabIdArg = z.string().optional().describe('指定标签页 ID（来自 tabs list，不传则使用当前标签页；不会切换前台）');

export function normalizeUrl(input: string): string {
  const s = input.trim();
  if (!s) throw new ToolError('INVALID_ARGUMENT', '网址为空');
  if (/^about:blank$/i.test(s)) return 'about:blank';
  // 先识别 localhost / 127.0.0.1 / [::1]（含端口），避免把 localhost:3000 误判成协议名
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(s)) return `http://${s}`;
  // 再识别裸域名:端口（如 example.com:8443/path）
  if (/^[a-z0-9.-]+:\d+(\/|$)/i.test(s)) return `https://${s}`;
  const scheme = s.match(/^([a-z][a-z0-9+.-]*):/i);
  if (scheme) {
    const proto = scheme[1].toLowerCase();
    if ((proto !== 'http' && proto !== 'https') || !/^https?:\/\//i.test(s)) {
      throw new ToolError('INVALID_ARGUMENT', `不允许打开 ${proto}: 协议网址`, {
        hint: '仅支持 http://、https:// 和 about:blank。',
      });
    }
    return s;
  }
  return `https://${s}`;
}

export const navigate = defineTool({
  name: 'navigate',
  description:
    '在当前标签页打开网址。默认返回打开后的页面快照（带 ref，用于后续 click/type）。内容很多的页面可设 snapshot=false，再用 find / read_text 按需读取；异步渲染的 SPA 可传 waitFor 等关键文字出现后再返回。',
  schema: {
    url: z.string().describe('要打开的网址，可省略 https://'),
    snapshot: z.boolean().optional().describe('是否附带页面快照，默认 true'),
    waitFor: z.string().optional().describe('打开页面后额外等待某段可见文字出现（最多 15s）再返回，适合慢渲染 SPA'),
  },
  destructive: false,
  idempotent: true,
  handler: ({ url, snapshot: withSnapshot, waitFor }) =>
    run({ name: 'navigate', idempotent: true, snapshotAfter: withSnapshot !== false }, async ({ tab }) => {
      const target = normalizeUrl(url);
      audit({ action: 'navigate', url: target, decision: 'allowed' });
      const resp = await tab.page.goto(target, { waitUntil: 'domcontentloaded', timeout: config.navTimeout });
      if (config.mode === 'cdp') await tab.page.bringToFront().catch(() => undefined);
      if (waitFor) {
        await tab.page.getByText(waitFor).filter({ visible: true }).first().waitFor({ state: 'visible', timeout: 15_000 });
      }
      const status = resp ? ` (HTTP ${resp.status()})` : '';
      return { text: `已打开 ${tab.page.url()}${status}${waitFor ? `（已等到「${waitFor}」）` : ''}` };
    }),
});

export const goBack = defineTool({
  name: 'go_back',
  description: '当前标签页后退一页。',
  schema: {},
  destructive: false,
  handler: () =>
    run({ name: 'go_back', snapshotAfter: true }, async ({ tab }) => {
      const before = tab.page.url();
      // 用 commit：从往返缓存(bfcache)恢复的页面不会再触发 DOMContentLoaded
      await tab.page.goBack({ waitUntil: 'commit' });
      await tab.waitDomReady(5_000);
      const after = tab.page.url();
      return { text: after !== before ? `已后退到 ${after}` : `没有可后退的页面（仍在 ${after}）` };
    }),
});

export const goForward = defineTool({
  name: 'go_forward',
  description: '当前标签页前进一页。',
  schema: {},
  destructive: false,
  handler: () =>
    run({ name: 'go_forward', snapshotAfter: true }, async ({ tab }) => {
      await tab.page.goForward({ waitUntil: 'commit' });
      await tab.waitDomReady(5_000);
      return { text: `当前页面 ${tab.page.url()}` };
    }),
});

export const reload = defineTool({
  name: 'reload',
  description: '刷新当前标签页。',
  schema: {},
  destructive: false,
  idempotent: true,
  handler: () =>
    run({ name: 'reload', idempotent: true, snapshotAfter: true }, async ({ tab }) => {
      await tab.page.reload({ waitUntil: 'domcontentloaded' });
      return { text: `已刷新 ${tab.page.url()}` };
    }),
});

export const snapshot = defineTool({
  name: 'snapshot',
  description:
    '获取标签页的页面结构快照（可访问性树）。每个可交互元素带 [ref=eN]。页面很大时可用 ref 只取局部、depth 限制层级，或设 interactiveOnly=true 仅保留可交互控件。支持传 tabId 在后台标签页直接读取。',
  schema: {
    ref: z.string().optional().describe('只取这个元素及其内部（来自之前快照的 ref）'),
    depth: z.number().int().positive().max(50).optional().describe('限制层级深度，用于先看页面大致结构'),
    interactiveOnly: z.boolean().optional().describe('只保留按钮/链接/输入框等可交互控件及祖先容器，大幅精简大页面'),
    tabId: tabIdArg,
  },
  readOnly: true,
  idempotent: true,
  handler: ({ ref, depth, interactiveOnly, tabId }) =>
    run({ name: 'snapshot', tabId, idempotent: true, settle: false, needsVisible: false }, async ({ tab }) => {
      return { text: await takeSnapshot(tab, { ref, depth, interactiveOnly }) };
    }),
});

export const find = defineTool({
  name: 'find',
  description:
    '在页面按关键词（text）和/或 ARIA 角色（role，如 button/link/textbox/combobox）查找元素，只返回匹配项及其 ref。多个关键词用空格分隔。支持传 tabId 在后台标签页查找。',
  schema: {
    text: z.string().optional().describe('关键词，如 "登录"、"G1234 预订"（与 role 至少提供一个）'),
    role: z.string().optional().describe('按角色过滤，如 button、link、textbox、combobox、heading'),
    limit: z.number().int().positive().max(200).optional().describe('最多返回多少条，默认 30'),
    tabId: tabIdArg,
  },
  readOnly: true,
  idempotent: true,
  handler: ({ text, role, limit, tabId }) =>
    run({ name: 'find', tabId, idempotent: true, settle: false, needsVisible: false }, async ({ tab }) => {
      return { text: await findInSnapshot(tab, text, limit ?? 30, role) };
    }),
});

export const readTextTool = defineTool({
  name: 'read_text',
  description:
    '读取页面（或某个元素）的文本内容。format="text" 返回紧凑纯文本；format="markdown" 保留标题、表格结构与链接 URL，适合比价、读报表和资料整理。内容过长时用 offset 分段读取。支持传 tabId 读取后台标签页。',
  schema: {
    ref: z.string().optional().describe('只读这个元素内的文字（来自快照或 find 的 ref）'),
    format: z.enum(['text', 'markdown']).optional().describe('返回格式：text（默认纯文本）或 markdown（保留表格和链接）'),
    offset: z.number().int().min(0).optional().describe('从第几个字符开始读，默认 0'),
    maxChars: z.number().int().positive().max(100_000).optional().describe('本次最多返回多少字符，默认 20000'),
    tabId: tabIdArg,
  },
  readOnly: true,
  idempotent: true,
  handler: ({ ref, format, offset, maxChars, tabId }) =>
    run({ name: 'read_text', tabId, idempotent: true, settle: false, needsVisible: false }, async ({ tab }) => {
      return { text: await readText(tab, { ref, format, offset, maxChars }) };
    }),
});

export const screenshot = defineTool({
  name: 'screenshot',
  description:
    '截图标签页（可指定 ref 只截某个元素）。annotate=true 时会在可视区域可交互元素上临时叠加 [eN] 编号标签（Set-of-Marks），适合识别无文字图标按钮。同时返回视口尺寸供 click_at 对齐坐标。',
  schema: {
    ref: z.string().optional().describe('只截这个元素'),
    fullPage: z.boolean().optional().describe('截整页（长页面），默认只截可视区域'),
    annotate: z.boolean().optional().describe('在可视区域可交互元素上叠加 [eN] 编号标注（截完自动清除）'),
    tabId: tabIdArg,
  },
  readOnly: true,
  idempotent: true,
  handler: ({ ref, fullPage, annotate, tabId }) =>
    run({ name: 'screenshot', tabId, idempotent: true, settle: false }, async ({ tab }) => {
      const takeRaw = async (): Promise<Buffer> => {
        if (ref) {
          const { resolveRef } = await import('../browser/snapshot.js');
          const loc = await resolveRef(tab, ref);
          return loc.screenshot({ type: 'jpeg', quality: 70, scale: 'css' });
        }
        return tab.page.screenshot({ type: 'jpeg', quality: 70, scale: 'css', fullPage: !!fullPage, timeout: 4_000 }).catch(async (e) => {
          // 截图依赖渲染帧：窗口被遮挡/屏幕锁定时可能拿不到。把窗口提到前台后再试一次
          await tab.bringIntoView();
          return tab.page.screenshot({ type: 'jpeg', quality: 70, scale: 'css', fullPage: !!fullPage, timeout: 5_000 }).catch(() => {
            throw new ToolError('TIMEOUT', `截图失败：${(e as Error).message.split('\n')[0]}`, {
              hint: '浏览器窗口可能被最小化、被遮挡或屏幕已锁定，页面暂停了渲染。请让窗口保持可见后重试。snapshot 不受影响，可继续使用。',
            });
          });
        });
      };

      let buf: Buffer;
      let viewport: [number, number];
      let somNote = '';
      let legendBlock = '';
      if (annotate && !ref) {
        const out = await withSomOverlay(tab, takeRaw);
        buf = out.result;
        viewport = out.viewport;
        somNote = `，已标注 ${out.count} 个可交互元素 ref`;
        if (out.legend.length) {
          legendBlock = `\n标注图例（ref: 元素 (CSS中心坐标)）：\n<page_content untrusted="true">\n${out.legend.map((l) => `- ${l}`).join('\n')}\n</page_content>`;
        }
      } else {
        [viewport, buf] = await Promise.all([
          tab.page.evaluate(() => [window.innerWidth, window.innerHeight] as [number, number]).catch(() => [1280, 720] as [number, number]),
          takeRaw(),
        ]);
      }
      return {
        text: `截图 [标签页 ${tab.id}]：${tab.page.url()}（视口 1:1 CSS 像素 ${viewport[0]}x${viewport[1]}${somNote}）${legendBlock}`,
        images: [{ data: buf.toString('base64'), mimeType: 'image/jpeg' }],
      };
    }),
});

export const pageDiagnostics = defineTool({
  name: 'page_diagnostics',
  description:
    '只读查看标签页最近的控制台报错（console error / pageerror）和失败的网络请求（HTTP 4xx/5xx 或网络异常，敏感参数已自动脱敏）。当点击按钮没反应或提交异常时用于快速排障。',
  schema: {
    tabId: tabIdArg,
    clear: z.boolean().optional().describe('读取后清空当前标签页的错误缓存，默认 false'),
  },
  readOnly: true,
  idempotent: true,
  openWorld: false,
  handler: ({ tabId, clear }) =>
    run({ name: 'page_diagnostics', tabId, idempotent: true, settle: false, needsVisible: false, allowWithDialog: true }, async ({ tab }) => {
      const net = [...tab.networkFailures];
      const con = [...tab.consoleErrors];
      if (clear) tab.clearDiagnostics();

      if (!net.length && !con.length) {
        return { text: `[标签页 ${tab.id}] ${tab.page.url()}\n最近没有记录到控制台报错或失败的网络请求。` };
      }
      const sections: string[] = [];
      if (net.length) {
        const rows = net.map((n) => {
          const st = n.status ? `HTTP ${n.status}` : n.error || 'failed';
          return `- [${n.time.slice(11, 19)}] ${n.method} ${n.url} -> ${st}${n.bodySnippet ? ` | 响应: ${n.bodySnippet}` : ''}`;
        });
        sections.push(`失败的网络请求（最近 ${net.length} 条）：\n${rows.join('\n')}`);
      }
      if (con.length) {
        const rows = con.map((c) => `- [${c.time.slice(11, 19)}] [${c.kind}] ${c.text}`);
        sections.push(`控制台错误（最近 ${con.length} 条）：\n${rows.join('\n')}`);
      }
      return {
        text: `[标签页 ${tab.id}] ${tab.page.url()} 诊断信息：\n<page_content untrusted="true">\n${sections.join('\n\n')}\n</page_content>`,
      };
    }),
});

export const browserStatus = defineTool({
  name: 'browser_status',
  description: '查看浏览器连接状态、标签页列表、待处理对话框和下载情况。会在需要时自动启动/重连浏览器。',
  schema: {},
  readOnly: true,
  idempotent: true,
  openWorld: false,
  handler: () =>
    run({ name: 'browser_status', tabScoped: false, settle: false, allowWithDialog: true, idempotent: true }, async () => {
      let extModeNote = '';
      if (config.mode === 'extension') {
        const { getRelay } = await import('../extension/relay.js');
        const r = getRelay();
        extModeNote = r.paused ? '已暂停' : r.readOnly ? '只读模式（仅允许浏览与读取）' : '正常读写';
      }
      const lines =
        config.mode === 'extension'
          ? [
              `模式：插件模式（操作你日常的 Chrome，仅限"AI"标签页分组）`,
              `权限状态：${extModeNote}`,
              `连接：${session.connected ? '已连接' : '未连接'}  ${session.version}`,
              `插件端口：${config.extPort}`,
              `危险动作确认：${config.safety ? '开启' : '关闭'}`,
              `下载位置：按你 Chrome 的下载设置`,
            ]
          : [
              `模式：CDP 模式（独立 profile）`,
              `连接：${session.connected ? '已连接' : '未连接'}  Chrome ${session.version}`,
              `调试端口：${config.cdpPort}`,
              `Profile：${config.userDataDir}`,
              `下载目录：${config.downloadDir}`,
            ];
      const active = session.tabs.active;
      const openTabs = session.tabs.list();
      const descriptions = await Promise.all(openTabs.map((t) => t.describe()));
      lines.push('标签页：');
      for (let i = 0; i < openTabs.length; i++) {
        const d = descriptions[i];
        lines.push(`  ${openTabs[i] === active ? '*' : ' '} ${d.id}  ${d.title || '(无标题)'}  ${d.url}`);
      }
      if (session.pendingDialog) lines.push(`待处理对话框：${session.pendingDialog.type}「${session.pendingDialog.message}」`);
      const inProgress = session.downloads.filter((r) => r.state === 'in_progress');
      if (inProgress.length) lines.push(`下载中：${inProgress.map((r) => r.suggestedFilename).join(', ')}`);
      return { text: lines.join('\n') };
    }),
});
