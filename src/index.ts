#!/usr/bin/env node
// 入口：先检查 Node 版本，再加载真正的服务。
// 这里不能有任何静态 import —— 静态 import 会先于下面的检查执行，
// 版本太旧时进程会直接崩掉，客户端只看到一句 "Server disconnected"。

/** 与 package.json 里的 engines.node 保持一致 */
const MIN_NODE_MAJOR = 22;

const major = Number(process.versions.node.split('.')[0]);
if (!(major >= MIN_NODE_MAJOR)) {
  process.stderr.write(
    [
      '',
      `[browser-mcp] 启动失败：需要 Node.js ${MIN_NODE_MAJOR} 或更高版本，当前是 v${process.versions.node}`,
      `[browser-mcp] 当前使用的 node：${process.execPath}`,
      '[browser-mcp] 解决办法（任选其一）：',
      `  1. 用 nvm 切到新版本：nvm install ${MIN_NODE_MAJOR} && nvm use ${MIN_NODE_MAJOR}，然后完全退出并重启 AI 客户端；`,
      `  2. 在 MCP 配置里把 "command" 写成 Node ${MIN_NODE_MAJOR}+ 的完整路径，这样以后切换 nvm 版本也不受影响。`,
      '',
    ].join('\n'),
  );
  process.exit(1);
}

const cmd = process.argv[2];
if (cmd === 'setup-extension' || cmd === 'extension-path') {
  const { setupExtension } = await import('./setup.js');
  setupExtension(cmd === 'extension-path');
} else if (cmd === 'doctor') {
  const { runDoctor } = await import('./doctor.js');
  await runDoctor();
} else if (cmd === '--version' || cmd === '-v') {
  const { createRequire } = await import('node:module');
  const pkg = createRequire(import.meta.url)('../package.json') as { version: string };
  process.stdout.write(pkg.version + '\n');
} else if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
  process.stdout.write(
    [
      'browser-mcp：让 AI 通过 MCP 操作真实的 Chrome',
      '',
      '用法：',
      '  browser-mcp                    启动 MCP 服务（由 AI 客户端调用，通常不需要手动运行）',
      '  browser-mcp setup-extension    把 Chrome 插件复制到 ~/.browser-mcp/extension，并显示安装步骤',
      '  browser-mcp doctor             检查 Node、Chrome、插件用户目录、令牌与端口状态',
      '  browser-mcp extension-path     只显示随包附带的插件目录',
      '  browser-mcp --version          显示版本',
      '',
    ].join('\n'),
  );
} else {
  await import('./server.js');
}
