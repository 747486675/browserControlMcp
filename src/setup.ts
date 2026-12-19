import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { config } from './config.js';

/**
 * 通过 npx 安装时，插件文件夹藏在 npm 缓存里，而且缓存随时可能被清理。
 * 所以把它复制到一个固定位置（~/.browser-mcp/extension），让用户在 Chrome 里加载这个目录。
 * 插件 ID 由 manifest.json 里的 key 决定，复制后 ID 不变，配对令牌照常可用。
 *
 * 注意：这是命令行用法，不是 MCP 服务，所以可以往 stdout 打印。
 */
export function setupExtension(pathOnly: boolean) {
  const src = join(config.packageRoot, 'extension');
  if (!existsSync(join(src, 'manifest.json'))) {
    process.stderr.write(`找不到随包附带的插件目录：${src}\n`);
    process.exit(1);
  }
  if (pathOnly) {
    process.stdout.write(src + '\n');
    return;
  }

  const dest = join(homedir(), '.browser-mcp', 'extension');
  mkdirSync(join(homedir(), '.browser-mcp'), { recursive: true });
  // 先删再拷，避免旧版本留下的多余文件
  rmSync(dest, { recursive: true, force: true });
  cpSync(src, dest, { recursive: true });

  process.stdout.write(
    [
      `插件已复制到：${dest}`,
      '',
      '在 Chrome 里安装（只需一次）：',
      '  1. 打开 chrome://extensions',
      '  2. 打开右上角的“开发者模式”',
      '  3. 点“加载已解压的扩展程序”，选择上面这个文件夹',
      '',
      '以后升级 browser-mcp 时，再运行一次本命令，然后在 chrome://extensions 里点插件上的刷新按钮即可。',
      '',
    ].join('\n'),
  );
}
