import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.js';

// 重要：stdout 专供 MCP stdio 协议使用，任何日志都不能写到 stdout。
let dirReady = false;
let stderrBroken = false;
let writing = false;

// 客户端异常断开时 stderr 管道会关闭；不捕获 error 会触发 uncaughtException → log.error → EPIPE 死循环
process.stderr.on('error', (err: NodeJS.ErrnoException) => {
  if (err?.code === 'EPIPE' || err?.code === 'ERR_STREAM_DESTROYED' || err?.code === 'ECONNRESET') {
    stderrBroken = true;
  }
});

function currentLogFile(): string | undefined {
  try {
    if (!dirReady) {
      mkdirSync(config.logDir, { recursive: true });
      dirReady = true;
    }
    const day = new Date().toISOString().slice(0, 10);
    return join(config.logDir, `browser-mcp-${day}.log`);
  } catch {
    return undefined;
  }
}

type Level = 'debug' | 'info' | 'warn' | 'error';

function write(level: Level, msg: string, extra?: unknown) {
  if (writing) return;
  writing = true;
  try {
    let line = `${new Date().toISOString()} [${level}] ${msg}`;
    if (extra !== undefined) {
      const detail = extra instanceof Error ? extra.stack || extra.message : safeJson(extra);
      line += ` ${detail}`;
    }
    line += '\n';
    const file = currentLogFile();
    if (file) {
      try {
        appendFileSync(file, line);
      } catch {
        /* ignore */
      }
    }
    if (!stderrBroken && (level !== 'debug' || process.env.BROWSER_MCP_DEBUG === '1')) {
      if (process.stderr.destroyed || !process.stderr.writable) {
        stderrBroken = true;
      } else {
        try {
          process.stderr.write(line);
        } catch {
          stderrBroken = true;
        }
      }
    }
  } finally {
    writing = false;
  }
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export const log = {
  debug: (m: string, e?: unknown) => write('debug', m, e),
  info: (m: string, e?: unknown) => write('info', m, e),
  warn: (m: string, e?: unknown) => write('warn', m, e),
  error: (m: string, e?: unknown) => write('error', m, e),
};

// 防止任何第三方代码误用 console.log 污染 stdout
console.log = (...args: unknown[]) => write('info', args.map(String).join(' '));
console.info = console.log;
console.debug = (...args: unknown[]) => write('debug', args.map(String).join(' '));

// 启动 5 秒后异步清理 30 天前的旧运行日志与审计日志（不阻塞启动、不阻止短进程退出）
setTimeout(() => {
  try {
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    for (const name of readdirSync(config.logDir)) {
      const m = name.match(/^(?:browser-mcp|audit)-(\d{4}-\d{2}-\d{2})\.(?:log|jsonl)$/);
      if (!m) continue;
      const ts = Date.parse(`${m[1]}T00:00:00Z`);
      if (Number.isFinite(ts) && ts < cutoff) {
        try {
          unlinkSync(join(config.logDir, name));
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* ignore */
  }
}, 5_000).unref();
