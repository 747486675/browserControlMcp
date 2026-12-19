import { handleDialog, waitForDownload } from './dialogs-downloads.js';
import { click, clickAt, drag, fillForm, hover, pressKey, scroll, selectOption, type, uploadFile, waitFor } from './interaction.js';
import { browserStatus, find, goBack, goForward, navigate, pageDiagnostics, readTextTool, reload, screenshot, snapshot } from './navigation.js';
import { tabs } from './tabs.js';
import type { ToolDef } from './types.js';

export const allTools: ToolDef<any>[] = [
  browserStatus,
  navigate,
  goBack,
  goForward,
  reload,
  snapshot,
  find,
  readTextTool,
  screenshot,
  pageDiagnostics,
  click,
  type,
  fillForm,
  pressKey,
  selectOption,
  uploadFile,
  drag,
  clickAt,
  hover,
  scroll,
  waitFor,
  tabs,
  handleDialog,
  waitForDownload,
];
