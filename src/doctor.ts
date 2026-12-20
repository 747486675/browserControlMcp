import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { config } from './config.js';
import { probe } from './browser/launcher.js';
import { EXTENSION_ID } from './extension/constants.js';
import { findExtensionProfile } from './extension/relay.js';

function isPortListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createConnection({ host: '127.0.0.1', port });
    const done = (v: boolean) => {
      s.destroy();
      resolve(v);
    };
    s.setTimeout(800, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

/** 命令行环境自检：一键排查 Node、Chrome、插件 Profile、令牌、端口与日志目录 */
export async function runDoctor() {
  const pkg = createRequire(import.meta.url)('../package.json') as { version: string };
  const detectedProfile = findExtensionProfile();
  const extDir = join(homedir(), '.browser-mcp', 'extension');
  const [extPortBusy, cdpVersion] = await Promise.all([
    isPortListening(config.extPort),
    probe(config.cdpPort, 1000),
  ]);

  const rows: [string, string][] = [
    ['browser-mcp 版本', `v${pkg.version}`],
    ['Node.js', `v${process.versions.node}（${process.execPath}）`],
    ['默认工作模式', `${config.mode}（由 BROWSER_MCP_MODE 决定）`],
    ['Chrome 可执行文件', config.chromePath ? `✓ ${config.chromePath}` : '✗ 未找到（请安装 Chrome 或设置 BROWSER_MCP_CHROME）'],
    [
      '插件所在 Chrome 用户',
      config.extProfile
        ? `✓ 已手动指定：${config.extProfile}（BROWSER_MCP_EXT_PROFILE）`
        : detectedProfile
          ? `✓ 自动识别：${detectedProfile}（插件 ID ${EXTENSION_ID}）`
          : '⚠ 未在默认 Chrome 用户目录检测到已启用的插件（若用插件模式，请先加载扩展或设 BROWSER_MCP_EXT_PROFILE）',
    ],
    [
      '本机扩展副本',
      existsSync(join(extDir, 'manifest.json'))
        ? `✓ ${extDir}`
        : `未复制到 ${extDir}（如直接从源码目录加载可忽略；npx 用户请运行 setup-extension）`,
    ],
    [
      '插件配对令牌',
      existsSync(config.extTokenFile) ? `✓ 已配对（${config.extTokenFile}）` : `尚未配对（首次连接时自动生成）`,
    ],
    [
      `插件中转端口 ${config.extPort}`,
      extPortBusy ? '运行中/被占用（可能已有另一个 MCP 实例正在监听，调用时会自动接管）' : '空闲（启动时自动监听）',
    ],
    [
      `CDP 调试端口 ${config.cdpPort}`,
      cdpVersion ? `✓ 已运行（${cdpVersion}）` : '未启动（CDP 模式首次调用时自动拉起独立 Chrome）',
    ],
    ['日志目录', config.logDir],
  ];

  const lines = ['browser-mcp 环境自检（doctor）', ''];
  for (const [k, v] of rows) lines.push(`  ${k.padEnd(18, ' ')}  ${v}`);
  lines.push('');
  process.stdout.write(lines.join('\n'));
}
