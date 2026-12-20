// 打包成 Claude 桌面版扩展（.mcpb）：用户双击即可安装，不用手动改配置文件。
// 用法：npm run pack:mcpb   →  输出 build/browsercontrol-mcp-<版本>.mcpb
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const stage = join(root, 'build', 'mcpb');
const out = join(root, 'build', `${pkg.name}-${pkg.version}.mcpb`);

function run(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.status !== 0) {
    console.error(`命令失败：${cmd} ${args.join(' ')}`);
    process.exit(r.status ?? 1);
  }
}

if (!existsSync(join(root, 'dist', 'index.js'))) {
  console.error('找不到 dist/index.js，请先运行 npm run build');
  process.exit(1);
}

// 1. 准备干净的打包目录：只放运行需要的文件
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
cpSync(join(root, 'dist'), join(stage, 'dist'), { recursive: true, filter: (p) => !p.endsWith('.map') });
cpSync(join(root, 'extension'), join(stage, 'extension'), { recursive: true });
for (const f of ['package.json', 'package-lock.json', 'LICENSE', 'NOTICE', 'README.md']) {
  cpSync(join(root, f), join(stage, f));
}
cpSync(join(root, 'extension', 'icons', '128.png'), join(stage, 'icon.png'));

// 2. 只安装生产依赖（不跑 prepare，不需要再编译）
run('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], stage);

// 3. 从编译结果里读出工具列表，写进 manifest（安装前 Claude 会展示给用户）
const { allTools } = await import(pathToFileURL(join(root, 'dist', 'tools', 'index.js')).href);
const tools = allTools.map((t) => ({ name: t.name, description: t.description.split('\n')[0] }));

const manifest = {
  manifest_version: '0.3',
  name: pkg.name,
  display_name: 'Browser MCP',
  version: pkg.version,
  description: '让 AI 操作你电脑上真实、可见的 Chrome：打开网页、点击、输入、下载、读取内容，危险动作需你确认。',
  long_description:
    '支持两种模式：插件模式（操作你日常用的 Chrome，只限“AI”标签页分组，需要先安装附带的 Chrome 插件）和 CDP 模式（自动打开一个 AI 专用的独立 Chrome）。详见 README。',
  author: { name: '747486675', url: 'https://github.com/747486675' },
  repository: { type: 'git', url: 'https://github.com/747486675/browserControlMcp.git' },
  homepage: 'https://github.com/747486675/browserControlMcp',
  license: pkg.license,
  keywords: pkg.keywords,
  icon: 'icon.png',
  server: {
    type: 'node',
    entry_point: 'dist/index.js',
    mcp_config: {
      command: 'node',
      args: ['${__dirname}/dist/index.js'],
      env: {
        BROWSER_MCP_MODE: '${user_config.mode}',
        BROWSER_MCP_EXT_PORT: '${user_config.ext_port}',
        BROWSER_MCP_EXT_PROFILE: '${user_config.ext_profile}',
      },
    },
  },
  tools,
  user_config: {
    mode: {
      type: 'string',
      title: '工作模式',
      description: 'extension = 插件模式（操作你日常的 Chrome，需安装插件）；cdp = 独立 Chrome 窗口',
      default: 'extension',
      required: false,
    },
    ext_port: {
      type: 'number',
      title: '插件端口',
      description: '插件模式下 MCP 与 Chrome 插件通信的本机端口，需与插件“设置”里一致',
      default: 9230,
      min: 1024,
      max: 65535,
      required: false,
    },
    ext_profile: {
      type: 'string',
      title: '插件所在 Chrome 用户目录（可选）',
      description: '多 Chrome 用户时可指定装有插件的目录名（如 Default / Profile 1）；留空自动识别',
      default: '',
      required: false,
    },
  },
  compatibility: {
    platforms: ['win32', 'darwin', 'linux'],
    runtimes: { node: pkg.engines.node },
  },
};
writeFileSync(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

// 4. 校验并打包
run('npx', ['-y', '@anthropic-ai/mcpb@2', 'validate', join(stage, 'manifest.json')], root);
rmSync(out, { force: true });
run('npx', ['-y', '@anthropic-ai/mcpb@2', 'pack', stage, out], root);
console.error(`\n已生成：${out}`);
