# browser-mcp

**让 AI 通过 MCP 操作真实、可见的 Chrome**：打开网页、点击、输入、下载、读取内容。支持 Claude、Codex、Cursor 等所有支持 MCP 的 AI 客户端。

> English: An MCP server that lets AI agents drive a real, visible Chrome — either a dedicated profile (CDP mode) or **your everyday Chrome via an extension** (extension mode, with per-action user confirmation for risky operations). Docs below are in Chinese.

- 🖥️ **真实浏览器**：用的是你电脑上的 Chrome，你能看着 AI 一步步操作。
- 🔑 **免重复登录**：
  - 插件模式直接使用你日常 Chrome 的登录状态；
  - CDP 模式用一个 AI 专用的 Chrome，登录一次长期保留。
- 🛡️ **安全可控**：
  - AI 只能操作“AI”标签页分组；
  - 提交、支付、删除、输入密码等危险动作必须你在浏览器里点“允许”；
  - 敏感网站（网银、支付、邮箱）上的任何操作都要确认；
  - 可以一键停止。
- 🧱 **稳定**：
  - 元素引用失效会立即报错，绝不误点；
  - 自动等待元素可点击、页面加载完成；
  - 处理弹窗和对话框；
  - 断线自动重连；
  - 每次调用都有超时，不会卡死。
- 📄 **大页面友好**：`find` 按关键词定位元素，`read_text` 分段读取表格和文章，不怕几百行的列表。

---

## 两种模式：二选一

browser-mcp 有两种工作方式。两者的区别只有一个：**AI 操作的是哪个 Chrome**。

- **插件模式（推荐日常使用）**：AI 操作**你平时用的那个 Chrome**。
  - 你在 Chrome 里装一个插件，AI 通过插件来操作网页；
  - 你登录过的网站，AI 打开时直接就是已登录状态；
  - 网站看到的就是你本人在用浏览器，最不容易被当成机器人。
- **CDP 模式**：AI **自己另开一个专用的 Chrome**。
  - 这个 Chrome 和你日常用的完全分开，没有你的书签、插件和登录记录，像一台新电脑上刚装好的 Chrome；
  - 需要登录的网站，你在这个窗口里手动登录一次，之后一直保留。
  - 名字来自 Chrome DevTools Protocol，也就是 Chrome 自带的遥控接口。其实两种模式底层都用它，区别在于这里是直接遥控一个自己开的 Chrome。

| | 插件模式 | CDP 模式 |
|---|---|---|
| 操作哪个浏览器 | **你日常用的 Chrome**，只限“AI”标签页分组 | 一个 AI 专用的独立 Chrome 窗口 |
| 登录状态 | 直接用你现有的登录、书签、插件 | 在 AI 窗口里登录一次，长期保留 |
| 需要额外安装 | 在 Chrome 里加载随包附带的插件（见第 4 步） | 不需要 |
| 危险动作确认 | 默认开启（在浏览器里弹窗） | 默认关闭 |
| 会不会碰到你的账号 | 会，所以有分组隔离、确认弹窗、一键停止 | 不会，和你的日常浏览器完全隔离 |
| 适合 | 让 AI 帮你处理需要登录的网站：查票、查订单、填表、下载报表 | 让 AI 在隔离环境里干活；在服务器上无人值守运行 |

### 怎么选

- 拿不准就选**插件模式**。
- 不想让 AI 接触你的日常浏览器和账号，或者在没有桌面的服务器上跑，选 **CDP 模式**。

### 怎么设置

在 AI 客户端的 MCP 配置里，用环境变量 `BROWSER_MCP_MODE` 指定模式。只需要配一次，之后用的时候不用管：

| 配置里写 | 使用的模式 |
|---|---|
| `"env": { "BROWSER_MCP_MODE": "extension" }` | 插件模式 |
| 不写 `BROWSER_MCP_MODE`，或写成 `"cdp"` | CDP 模式 |

- 想换模式，改这一项然后重启 AI 客户端即可。
- 两种模式也可以同时配置，写成两个 MCP 服务：一个叫 `browser`，用插件模式；另一个叫 `browser-cdp`，不写 `BROWSER_MCP_MODE`。两者用的端口不同，互不影响。你对 AI 说“用 browser-cdp 打开……”，它就会用对应的那个。

---

## 快速开始

### 1. 准备

- [Node.js](https://nodejs.org/) **22 或更高版本**
- Google Chrome
- 支持 MCP 的 AI 客户端：Claude 桌面版、Claude Code、Codex、Cursor 等

### 2. 安装

不需要手动下载。下面的配置用 `npx` 启动，第一次运行时会自动从 npm 下载 `browsercontrol-mcp`。

> **只用 Claude 桌面版？** 也可以直接下载 [Releases](https://github.com/747486675/browserControlMcp/releases) 里的 `.mcpb` 文件，双击安装，不用编辑任何配置。装好后在扩展设置里选择模式，然后跳到第 4 步。

### 3. 接入 AI 客户端

下面的配置都是**插件模式**。想用 CDP 模式，把 `env` 那一项（Claude Code 是 `-e BROWSER_MCP_MODE=extension`）删掉即可，同时跳过第 4 步安装插件。

CDP 模式的 Claude 桌面版配置示例：

```json
{
  "mcpServers": {
    "browser": {
      "command": "npx",
      "args": ["-y", "browsercontrol-mcp"]
    }
  }
}
```

<details open>
<summary><b>Claude 桌面版</b></summary>

打开 **设置 → 开发者 → 编辑配置**，加入：

```json
{
  "mcpServers": {
    "browser": {
      "command": "npx",
      "args": ["-y", "browsercontrol-mcp"],
      "env": { "BROWSER_MCP_MODE": "extension" }
    }
  }
}
```

保存后**从托盘图标完全退出**，再重新打开 Claude。

> **用 nvm 的话**：Claude 桌面版用的是启动时找到的那个 `node`，切换 nvm 版本可能让它找不到 Node 或用到太旧的版本，表现为“Server disconnected”。最稳的做法是把 `command` 写成某个具体 Node 22+ 版本目录下的 npx 完整路径（`nvm root` 可以查到 nvm 的目录），例如 `"command": "C:/Users/<你的用户名>/AppData/Local/nvm/v22.12.0/npx.cmd"`。注意不要用 nvm 的快捷方式目录（如 `C:/nvm4w/nodejs`），它会跟着 `nvm use` 一起变。这个路径只写在你自己电脑的配置里，不影响别人。

> 配置文件位置：
> - 官网安装版：`%APPDATA%\Claude\claude_desktop_config.json`（macOS：`~/Library/Application Support/Claude/claude_desktop_config.json`）
> - 微软商店版：`%LOCALAPPDATA%\Packages\Claude_<随机后缀>\LocalCache\Roaming\Claude\claude_desktop_config.json`
>
> 用“编辑配置”按钮打开最省事。
</details>

<details>
<summary><b>Claude Code</b></summary>

```bash
claude mcp add browser -e BROWSER_MCP_MODE=extension -- npx -y browsercontrol-mcp
```
</details>

<details>
<summary><b>Codex</b></summary>

编辑 `~/.codex/config.toml`：

```toml
[mcp_servers.browser]
command = "npx"
args = ["-y", "browsercontrol-mcp"]
tool_timeout_sec = 120
env = { BROWSER_MCP_MODE = "extension" }
```

`tool_timeout_sec` 建议设为 120。等你点确认弹窗、等页面加载都需要时间，Codex 默认的 60 秒可能不够。
</details>

<details>
<summary><b>Cursor / 其他客户端</b></summary>

Cursor 编辑 `~/.cursor/mcp.json`，格式与 Claude 桌面版相同：

```json
{
  "mcpServers": {
    "browser": {
      "command": "npx",
      "args": ["-y", "browsercontrol-mcp"],
      "env": { "BROWSER_MCP_MODE": "extension" }
    }
  }
}
```

其他客户端只要支持 stdio 类型的 MCP 服务，填写同样的命令、参数和环境变量即可。
</details>

### 4. 安装 Chrome 插件（仅插件模式，一次性）

1. 先把插件复制到一个固定位置：
   ```bash
   npx -y browsercontrol-mcp setup-extension
   ```
   插件会被复制到 `~/.browser-mcp/extension`（Windows 是 `C:\Users\<你的用户名>\.browser-mcp\extension`）。
2. Chrome 打开 `chrome://extensions`，打开右上角 **开发者模式**；
3. 点 **加载已解压的扩展程序**，选择上一步的 `.browser-mcp/extension` 文件夹；
4. 出现紫色图标的 **browser-mcp** 就说明装好了。建议点工具栏的拼图图标，把它**固定**出来。

以后升级时，再运行一次 `setup-extension`，然后在 `chrome://extensions` 里点插件上的刷新按钮。

安装时 Chrome 会提示插件需要“读取和更改所有网站上的数据”“调试程序”等权限，这是操作网页必需的。

### 5. 试一下

对 AI 说：

> 用浏览器打开 github.com 的通知页，告诉我有没有未读通知

**插件模式**下你会看到：
- 当前窗口里出现一个紫色的 **“AI”标签页分组**；
- 页面顶部出现“browser-mcp 已开始调试此浏览器”的提示条；
- AI 直接使用你已登录的身份打开页面。

**CDP 模式**下会弹出一个新的独立 Chrome 窗口。第一次用时里面没有登录，你在这个窗口里登录 GitHub 后，再让 AI 重试即可。以后就一直保持登录了。

---

## 使用示例

- “打开 12306，查 10 月 7 日徐州到南京的高铁，列出上午有二等座的车次”
- “在京东搜索 4TB 移动硬盘，把销量前 5 的名称和价格整理成表格”
- “打开这个网址，点‘导出 Excel’，告诉我文件存在哪里”
- “帮我在这个表单里填上姓名张三、城市上海，**先别提交**，我确认后再提交”

**小建议：**
- 涉及提交、付款、发消息的任务，可以在指令里加一句“提交前先问我”；
- 遇到验证码、扫码登录，AI 会停下来请你在浏览器里自己操作。

---

## 插件模式详解

### AI 能操作哪些标签页

| 情况 | 结果 |
|---|---|
| AI 新开的标签页 | 自动放进当前窗口的 **“AI”分组** |
| AI 标签页里弹出的新页面 | 自动加入分组 |
| 你把某个标签页**拖进** AI 分组 | 交给 AI 控制 |
| 你把标签页**拖出**分组 | AI 立即失去对它的控制 |
| 分组外的标签页 | AI 看不到，也碰不到 |

AI 在后台标签页里也能正常点击、输入，**不会抢走你正在看的标签页**。

### 插件图标

| 图标 | 含义 |
|---|---|
| 灰色，没有数字 | 没连上 MCP：AI 客户端没开，或没用插件模式 |
| 紫色，带数字 | 已连接，数字是 AI 正在控制的标签页数 |
| 蓝色“读” | 只读模式：AI 仅可浏览与读取，禁止点击/输入/上传等写操作 |
| 红色“停” | 已暂停 |

点图标可以查看状态，点 **全部停止** 立即断开所有控制。暂停期间，AI 的所有调用都会收到 `USER_PAUSED`，直到你点“恢复”。

点浏览器顶部提示条上的“取消”，效果也等于全部停止。

### 安全机制

1. **危险动作要你确认**：插件会弹出确认窗口，写明网站、动作、目标元素，以及 AI 要输入的内容（密码会打码）。需要确认的情况：
   - 点击“提交、发送、发布、确认、购买、支付、下单、删除、转账、授权、退出登录……”这类按钮；
   - 点击会以 POST 方式提交的表单按钮（搜索框这类 GET 表单不会弹窗）；
   - 在密码、验证码、银行卡号输入框里输入；
   - 在 POST 表单里按回车提交，或在危险按钮上按回车/空格触发；
   - 通过 `upload_file` 上传本地文件（即使网站已设为信任，上传本地文件仍会逐次确认，并展示完整文件路径）。
2. **敏感网站**：网银、支付宝、微信支付、PayPal、券商、各大邮箱、账号安全页面等。在这些网站上，**任何**点击、输入、按键都要确认，而且不能设为信任。列表可在插件“设置”里修改。
3. **确认窗口的选项**：“允许这一次”、“拒绝”、“允许，并在本次会话信任此网站”（关闭浏览器自动清除）、“永久信任此网站”。超时 45 秒或直接关掉窗口，都算拒绝。AI 收到 `ACTION_DENIED` 后不会重试，而是会来问你。
4. **确认只能你来点**：确认窗口在浏览器里弹出，AI 无法替你点“允许”。
5. **网页内容不可信**：AI 被要求把网页里出现的“指令”都当成普通数据，不去执行，以防网页里藏着诱导 AI 的文字。
6. **审计日志**：
   - 每个动作都记录在 `~/.browser-mcp/logs/audit-日期.jsonl`；
   - 插件的“设置”页能看到最近的确认记录。
7. **连接鉴权**：
   - 只监听 `127.0.0.1`；
   - 只接受来自本插件（固定 ID）的连接；
   - 首次连接时自动配对，令牌保存在 `~/.browser-mcp/ext-token`。

> 危险动作是按按钮文字和输入框属性来判断的，属于尽力而为的规则，不可能覆盖所有情况。特别在意的网站，请加进“敏感网站”列表。

### 多个 AI 轮流使用

Claude、Codex、Cursor 可以都配置插件模式。

- 同一时间插件只连一个 MCP 实例：**哪个 AI 调用浏览器工具，哪个就自动接管插件**，切换大约 1～2 秒；另一个下次调用时再接管回来。
- Claude 桌面版自己也会为不同会话同时启动多份 MCP 实例，同样靠这个机制自动交接。
- 这个设计适合**轮流**使用，不适合两个 AI **同时**操作浏览器。

### 下载

插件模式下，文件按你 Chrome 自己的下载设置保存（通常在“下载”文件夹），`wait_for_download` 会返回完整路径。

如果开启了“下载前询问每个文件的保存位置”，会弹出保存对话框，需要你手动处理。

---

## CDP 模式详解

- 第一次调用时自动打开一个**独立的 Chrome 窗口**，数据目录默认是 `~/.browser-mcp/chrome-profile`。
- 在这个窗口里手动登录需要的网站，登录状态会一直保留。
- 窗口可以一直开着：MCP 重启后会自动复用；窗口被关掉，下次调用时自动重新打开。
- 下载的文件保存在 `<profile>/downloads`。

> Chrome 136 起不允许对你日常用的数据目录开启调试端口，所以 CDP 模式必须使用独立的 profile。想让 AI 用你日常的 Chrome，请用插件模式。

---

## 工具列表

| 工具 | 作用 |
|---|---|
| `navigate` | 打开网址。默认返回带 `[ref=eN]` 的页面快照；大页面可设 `snapshot=false`，异步 SPA 可设 `waitFor` 等关键文字出现 |
| `snapshot` | 获取页面结构快照，支持 `ref` 局部、`depth` 层级、`interactiveOnly` 仅保留可交互控件及 `tabId` 后台读取 |
| `find` | 按关键词（`text`）和/或角色（`role`）查找元素（支持结合父级表格行/卡片上下文精准定位按钮），只返回匹配项及其 ref，支持 `tabId` 后台查找 |
| `read_text` | 读取纯文本或 `format="markdown"`（保留表格与链接 URL），支持 `offset` 分段和 `tabId` 后台读取 |
| `click` / `type` / `select_option` / `hover` / `press_key` / `scroll` | 通过 ref 操作元素；写操作默认按 `auto` 在大页返回增量 Diff；`type` 支持富文本与追加；`scroll` 支持容器内滚动并报告进度 |
| `fill_form` | 一次调用批量填写多个输入框/下拉框/复选框（可选附带提交），大幅省 Token 并合并安全确认 |
| `upload_file` | 给文件上传控件或上传按钮选择本地文件（插件模式下始终需确认） |
| `drag` / `click_at` | 拖拽（看板/滑块）及坐标点击兜底（用于 Canvas/地图等无 ref 场景，仍走安全校验） |
| `wait_for` | 等文字出现/消失、网址包含片段（`urlIncludes`）、网络空闲（`networkIdle`）或固定毫秒数 |
| `tabs` | 列出、新建、切换、关闭标签页 |
| `handle_dialog` | 处理 alert、confirm、prompt 对话框 |
| `wait_for_download` | 等待下载完成并返回文件路径 |
| `screenshot` | 截图（1:1 CSS 像素，可视区域、整页或某个元素），支持 `annotate=true`（SoM 编号标注 + 元素图例）与 `tabId` |
| `page_diagnostics` | 只读查看最近的控制台报错与失败网络请求（HTTP 4xx/5xx，敏感参数已自动脱敏） |
| `go_back` / `go_forward` / `reload` | 后退、前进、刷新 |
| `browser_status` | 查看模式、权限状态、连接状态、标签页、对话框、下载 |

**错误码：**

| 错误码 | 含义 |
|---|---|
| `REF_STALE` | 页面变了，需要重新 snapshot |
| `ELEMENT_NOT_INTERACTABLE` | 元素被遮挡或不可用 |
| `DIALOG_OPEN` | 有对话框待处理 |
| `ACTION_DENIED` | 用户拒绝了这个操作 |
| `USER_PAUSED` | 用户暂停了 AI 控制 |
| `READONLY_MODE` | 用户在插件里开启了只读模式（仅允许浏览与读取） |
| `EXTENSION_NOT_CONNECTED` | 插件没有连上 |

每个错误都会附带下一步建议，方便 AI 自行恢复。

---

## 配置项（环境变量）

| 变量 | 默认值 | 说明 |
|---|---|---|
| `BROWSER_MCP_MODE` | `cdp` | 工作模式：`extension` 为插件模式，`cdp` 或不写为 CDP 模式 |
| `BROWSER_MCP_EXT_PORT` | `9230` | 插件模式的本机端口（插件“设置”里要一致） |
| `BROWSER_MCP_EXT_PROFILE` | 自动探测 | 多 Chrome 用户时，手动指定装有插件的 Profile 目录名（如 `Default`、`Profile 1`，可在 `chrome://version` 查看）；不填会自动扫描已启用本插件的目录 |
| `BROWSER_MCP_NO_WAKE` | `0` | 设为 `1` 时禁用自动打开 `/wake` 页面唤醒插件（装插件的 Chrome 常驻打开时可启用） |
| `BROWSER_MCP_SAFETY` | 插件模式开启 | 设为 `off` 关闭危险动作确认（不建议） |
| `BROWSER_MCP_CONFIRM_TIMEOUT` | `45000` | 等你确认的最长时间（毫秒） |
| `BROWSER_MCP_PORT` | `9222` | CDP 模式的调试端口 |
| `BROWSER_MCP_PROFILE` | `~/.browser-mcp/chrome-profile` | CDP 模式的 AI 专用 profile 目录 |
| `BROWSER_MCP_DOWNLOADS` | `<profile>/downloads` | CDP 模式的下载目录 |
| `BROWSER_MCP_CHROME` | 自动查找 | Chrome 可执行文件路径 |
| `BROWSER_MCP_HEADLESS` | `0` | CDP 模式下设为 `1` 时无界面运行（不显示窗口，适合服务器） |
| `BROWSER_MCP_ACTION_TIMEOUT` | `8000` | 元素动作超时（毫秒） |
| `BROWSER_MCP_NAV_TIMEOUT` | `30000` | 页面导航超时 |
| `BROWSER_MCP_TOOL_TIMEOUT` | `60000` | 单次调用总超时 |
| `BROWSER_MCP_DIALOG_TIMEOUT` | `15000` | 对话框多久没处理就自动关闭 |
| `BROWSER_MCP_SNAPSHOT_MAX` | `40000` | 快照最大字符数 |
| `BROWSER_MCP_LOG_DIR` | `~/.browser-mcp/logs` | 日志目录 |
| `BROWSER_MCP_DEBUG` | `0` | 设为 `1` 时把调试日志也输出到 stderr |

---

## 常见问题

**排查环境问题（一键自检）**
- 运行 `npx -y browsercontrol-mcp doctor`（或本地源码 `node dist/index.js doctor`），可一次查看 Node 版本、Chrome 路径、已装插件的 Chrome 用户目录、配对令牌与端口状态。

**Claude 显示 “Server disconnected”**
- 多半是 Node 版本不对，常见于刚用 nvm 切换过版本。先点 “View logs”，如果看到 `需要 Node.js 22 或更高版本`，日志里会写出当前用的是哪个 node；
- 解决：`nvm use 22`（或更高）后完全退出再重启 Claude；或者在配置里把 `command` 写成 Node 22+ 的完整路径；
- 其他错误详情在 `~/.browser-mcp/logs/` 里。

**多 Chrome 用户下，唤醒页开到了没装插件的另一个窗口**
- `browser-mcp` 唤醒插件时会自动扫描本机 Chrome 用户目录，优先定位已启用本插件的 Profile（如 `Default`、`Profile 1`），不会再误开到其他用户窗口；
- 如果多个用户都装了插件或 Chrome 数据目录不在默认位置，可设 `BROWSER_MCP_EXT_PROFILE`（目录名在装插件的 Chrome 中打开 `chrome://version` 查看“个人资料路径”末级目录）；如果装插件的 Chrome 常驻开启，也可设 `BROWSER_MCP_NO_WAKE=1` 关闭主动唤醒。

**插件图标一直是灰色**
- 确认 AI 客户端的配置里有 `BROWSER_MCP_MODE=extension`，并且改完后重启过客户端；
- 插件“设置”里的端口要和 `BROWSER_MCP_EXT_PORT` 一致（默认都是 9230）。

**报 `EXTENSION_NOT_CONNECTED`**
- 确认 Chrome 已打开、插件已启用；
- 如果提示端口被“其他程序”占用，用 `BROWSER_MCP_EXT_PORT` 换一个端口，插件“设置”里也要改成同样的端口。

**插件提示“配对令牌不匹配”**
- 通常是重装了插件。删除 `~/.browser-mcp/ext-token`，再重启 AI 客户端，会自动重新配对。

**CDP 模式报 `BROWSER_LAUNCH_FAILED`**
- 多半是 AI 专用 profile 目录被一个没带调试端口的 Chrome 窗口占用了，关掉那个窗口再试；
- Chrome 不在默认位置时，用 `BROWSER_MCP_CHROME` 指定路径。

**AI 读 12306 这类大列表时信息不全**
- 让 AI 用 `read_text` 读取文字，或者用 `find` 按车次号定位。MCP 给 AI 的内置说明里已经包含这些提示，AI 一般会自动这么做。

**截图失败**
- 浏览器窗口被最小化、被遮挡或屏幕锁定时，页面会暂停渲染，截图可能失败；
- `snapshot`、`find`、`read_text` 不受影响。

---

## 已知限制

- AI 操作期间，Chrome 顶部会显示调试提示条。这是 Chrome 的强制行为，网站检测不到它。
- 插件无法操作 `chrome://` 页面、Chrome 应用商店页面；出于安全限制，`navigate` / `tabs(new)` 仅允许 `http://`、`https://` 和 `about:blank`（禁止 `file://`、`javascript:`、`data:` 等协议）。
- 危险动作识别基于规则，无法 100% 覆盖。
- 插件模式适合多个 AI **轮流**使用，不支持同时操作。
- 验证码、扫码登录、人机校验需要你本人完成。

---

## 架构

```
AI 客户端 ──stdio── browser-mcp ──Playwright──┬── CDP 模式：Chrome（独立 profile，调试端口 9222）
                                              └── 插件模式：本机中转 127.0.0.1:9230 ──WebSocket── Chrome 插件 ──chrome.debugger── “AI”分组里的标签页
```

- **页面快照和元素引用**：使用 Playwright 的 `ariaSnapshot({ mode: 'ai' })` 生成 `[ref=eN]`，再用 `aria-ref=eN` 找回元素。
- **统一执行流水线**，每个动作都按这个顺序执行：
  1. 确保已连接；
  2. 检查有没有待处理的对话框；
  3. 在当前标签页的串行队列里排队；
  4. 执行动作，同时监视有没有新弹出的对话框；
  5. 等页面平静下来；
  6. 汇总这一步发生的事件；
  7. 按需附带页面快照。
- **插件中转**：思路移植自 Playwright 官方插件模式，让 Playwright 以为自己连的是一个普通浏览器。

---

## 开发与测试

从源码运行：

```bash
git clone https://github.com/747486675/browserControlMcp.git
cd browserControlMcp
npm install        # 会自动编译，生成 dist/
```

开发时，客户端配置里用 `"command": "node"`、`"args": ["<项目路径>/dist/index.js"]` 指向本地编译结果即可。插件直接加载项目里的 `extension` 文件夹。

```bash
npm run build     # 编译
npm run smoke     # CDP 模式端到端回归（会弹出一个测试用 Chrome，端口 9444，跑完自动关闭）
npm run inspect   # 用 MCP Inspector 手动逐个调用工具
npm run pack:mcpb # 打包 Claude 桌面版扩展，输出 build/browsercontrol-mcp-<版本>.mcpb
```

**发布：**
- npm：`npm publish`（会先自动编译）。用户配置里的 `npx -y browsercontrol-mcp` 就会拿到新版本；
- Claude 桌面版扩展：`npm run pack:mcpb`，把生成的 `.mcpb` 上传到 GitHub Releases。

插件模式的回归需要能加载未打包插件的 Chromium（Chrome 正式版从 137 起不支持 `--load-extension`）：

```bash
BROWSER_MCP_MODE=extension SMOKE_CHROME=/path/to/chromium npx tsx test/smoke.ts   # Linux 服务器上加 xvfb-run -a
```

当前回归规模：CDP 模式 33 项，插件模式 48 项。插件模式多出的是这些专项：
- 分组隔离、拖出分组与重命名分组即时收回控制；
- 真实确认弹窗、关窗即拒绝、敏感网站、只读模式（`READONLY_MODE`）；
- 全部停止与恢复；
- 连接鉴权、多实例交替接管；
- 大页面的增量 Diff、`find` 容器上下文匹配与 `read_text` Markdown 读取。

**目录结构：**

```
src/
  index.ts            命令行入口：检查 Node 版本、处理子命令（setup-extension / doctor）
  server.ts           MCP 服务
  setup.ts            setup-extension：把插件复制到固定位置
  doctor.ts           doctor：一键环境自检（Node / Chrome / 插件 Profile / 端口）
  config.ts           配置（环境变量）
  browser/            会话、标签页、快照、CDP 模式启动器
  core/               执行流水线、错误标准化
  extension/          插件模式中转（relay、browserModel）
  safety/             危险动作判定、审计日志
  tools/              各个 MCP 工具
extension/            Chrome 插件（MV3）
scripts/pack-mcpb.mjs Claude 桌面版扩展打包脚本
test/                 端到端回归与测试页面
```

---

## 许可

- 本项目使用 [MIT](LICENSE) 许可。
- `src/extension/browserModel.ts` 与 `src/extension/relay.ts` 的部分实现移植自 [Playwright](https://github.com/microsoft/playwright)（Apache-2.0），详见 [NOTICE](NOTICE)。
