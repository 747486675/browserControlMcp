import type { ZodRawShape, z } from 'zod';
import type { ToolResult } from '../core/executor.js';

export interface ToolDef<S extends ZodRawShape = ZodRawShape> {
  name: string;
  description: string;
  schema: S;
  /** 是否只读（MCP annotations） */
  readOnly?: boolean;
  /** 是否具有破坏性/不可逆副作用（MCP annotations；只读工具自动为 false） */
  destructive?: boolean;
  /** 是否幂等（MCP annotations） */
  idempotent?: boolean;
  /** 是否与外部世界交互（MCP annotations，默认 true） */
  openWorld?: boolean;
  handler: (args: z.objectOutputType<S, z.ZodTypeAny>) => Promise<ToolResult>;
}

export function defineTool<S extends ZodRawShape>(def: ToolDef<S>): ToolDef<S> {
  return def;
}
