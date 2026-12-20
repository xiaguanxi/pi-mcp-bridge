# pi-mcp-bridge

[English](README.md) | **简体中文**

极简 4 工具的本机 MCP 桥接工具：把本机文件、命令行、Skill 与本机 stdio MCP 服务器，通过**无状态 MCP + OAuth 2.1 + Cloudflare Tunnel** 安全开放给网页端 Agent（**Gemini 网页版**、**ChatGPT**、**Claude**），附带 **Windows 托盘桌面应用**（支持英文 / 简体中文界面，默认英文）。

---

## 为什么做这个项目

**初衷**：**Gemini 网页版**与 **Antigravity** 拥有各自独立的用量额度，但目前在 Windows 上，Gemini 网页版仍无法直接访问和操作本机文件与项目。为了充分利用这份独立额度、告别来回复制粘贴代码和文件，`pi-mcp-bridge` 希望通过轻量安全的 MCP 桥接，赋予 Gemini 网页版（以及 ChatGPT、Claude 等其他网页端 Agent）直接操作本地项目的能力。

围绕这个目标，项目在设计上做了以下关键取舍：

- **极简 4 工具（pi 哲学）**：远程 Agent 看到的工具始终只有 4 个（`read`、`write`、`edit`、`powershell` / `bash`，Schema 总量不到 5 KB），不会把几十个工具塞爆模型上下文。
- **零工具膨胀复用本机 Skill 与 MCP**：本机已有的 `SKILL.md` 工作流以及 Cursor、Claude Code / Desktop、Windsurf、Gemini CLI、Antigravity 的 MCP 服务器都能按需调用，但远程工具列表保持精简不变。
- **面向网页端 Agent（尤其是 Gemini 网页版）的实战适配**：
  - 完全**无状态 JSON** MCP 端点（不发会话 ID、不用 SSE 预热、GET 返回 405），避免网页客户端会话失效后无法自动重连；
  - `read` 读取图片自动缩放，并按客户端自动切换编码（实测 Gemini 网页端会丢弃标准 `image` 块且只保留单个 text 块，因此对 Gemini 自动切换为嵌入资源 `resource` + 合并后的单个 text 块）；
  - **命令自动转后台**：超过等待时长的命令自动返回 `task_id` 继续在后台运行，避开云端客户端（约 125 秒）与 Cloudflare（约 100 秒）的单次调用超时限制。
- **URL 无密钥 + 本机强安全控制**：内置 OAuth 2.1（RFC 7591 动态注册、PKCE S256、刷新令牌轮换），支持目录读写/只读白名单、分级审批、危险命令强制拦截与一键暂停。
- **Windows 开箱即用**：轻量桌面壳直接运行在 Windows 10/11 系统自带的 `.NET Framework 4.8` 上，Release 包内置 `Node.js` 和 `cloudflared`，下载解压或安装后直接双击即可运行。

---

## 工作原理与架构

```text
  Gemini 网页版 / ChatGPT / Claude（云端）
                 │  HTTPS POST /mcp（OAuth 2.1 Bearer，无状态 JSON）
                 ▼
         Cloudflare 边缘 ─────── Cloudflare 隧道（cloudflared）
                 │
                 ▼  http://127.0.0.1:8787（公网 MCP + OAuth 端口）
┌─────────────────────────── pi-mcp-bridge（Node 22+）───────────────────────────┐
│  • OAuth 2.1 授权服务（/.well-known/*, /oauth/*）→ 本机面板确认 / 备用口令     │
│  • 无状态 MCP 处理层（/mcp）                     → 4 个 pi 风格工具            │
│  • PathGuard + 审批引擎                          → 目录白名单 + 危险命令拦截   │
│  • Skill 注册表                                  → SKILL.md 索引 + 自动只读授权│
│  • 本机 MCP 常驻进程池（stdio）                  → 首次调用启动 + 空闲自动停止 │
├────────────────────────────────────────────────────────────────────────────────┤
│  http://127.0.0.1:8788（仅回环监听 —— 绝不经过隧道暴露到公网）                 │
│  • 本机管理面板（WebView2 托盘应用 / 浏览器，中英双语，SSE 实时推送）          │
│  • /local/mcp/* 本机桥接接口（每次启动随机生成独立密钥，仅限 shell `mcp` 使用）│
└────────────────────────────────────────────────────────────────────────────────┘
```

1. **双端口隔离**：MCP 与 OAuth 端点监听 `127.0.0.1:8787`（供 `cloudflared` 转发）；本机面板与 `/local/mcp/*` 监听 `127.0.0.1:8788`（仅回环访问，做 Host 头、同源与随机密钥三层校验，绝不经过隧道）。
2. **无状态 Streamable HTTP MCP**：每次 `POST /mcp` 都是独立的 JSON-RPC 请求并返回 `application/json`，杜绝网页客户端因会话过期导致的卡死或握手失败。
3. **桌面外壳进程托管**：Windows 托盘程序（`pi-mcp-bridge.exe`，WinForms + WebView2）通过标准输入输出托管后台 Node 进程；退出程序时自动回收后台、运行中的命令任务、本机 MCP 进程与 `cloudflared` 隧道。

---

## 快速开始

### 方式一：Windows 桌面版（推荐）

前往 GitHub **Releases** 页面下载：

- **安装版**：`pi-mcp-bridge-v<版本>-win-x64-setup.exe`（双击安装，无需管理员权限）
- **便携版**：`pi-mcp-bridge-v<版本>-win-x64-portable.zip`（解压后直接双击 `pi-mcp-bridge.exe`）

发布包已**内置 Node.js 和 cloudflared**，桌面外壳直接基于 Windows 10 / 11 系统自带的 `.NET Framework 4.8` 运行，免装 .NET 运行时（旧版 Win10 若缺少 Edge WebView2，启动时会给出官方下载链接）。

> - 未签名的 Release 程序首次运行可能触发 Windows SmartScreen 提示，点击「更多信息 → 仍要运行」即可。
> - 为保证安全，首次启动时**默认不开放任何本机目录**，请在「Folders / 目录」页添加需要授权的文件夹。
> - 软件默认英文，可随时通过**顶部栏切换按钮**、**Settings 设置页**或**系统托盘右键菜单**一键切换英文 / 简体中文。

### 方式二：命令行运行（Windows / macOS / Linux）

需要 **Node.js 22.19+**（原生直接运行 `.ts`，无需编译）：

```bash
git clone https://github.com/xiaguanxi/pi-mcp-bridge.git
cd pi-mcp-bridge
npm install
node src/main.ts
```

配置文件与日志保存在 `%APPDATA%\pi-mcp-bridge\`（Windows）或 `~/.config/pi-mcp-bridge/`（macOS / Linux）。完整配置项见 [src/config.ts](src/config.ts)。

---

## 如何建立连接

### 第一步：开放本机目录

打开 **目录（Folders）** 页，点击 **添加目录…**：
- 每个目录可独立开关、切换 **读写（Read/Write）** 或 **只读（Read-only）**，修改立即生效。
- 第一个启用的读写目录会自动成为 **默认工作目录**（相对路径和命令行默认 `cwd` 均以此为准）。

### 第二步：配置公网隧道

打开 **连接（Connect）** 页，选择一种隧道模式：

1. **Quick Tunnel（临时公网地址，无需账号）**
   - 选中 **Quick Tunnel**，点击 **保存并连接**。
   - 自动分配 `https://<随机前缀>.trycloudflare.com/mcp`，适合快速体验（重启后地址会变）。
2. **Named Tunnel（固定域名，日常使用推荐）**
   - 在 **Cloudflare Zero Trust → Networks → Tunnels** 中创建隧道，复制 Windows 连接器命令里以 `eyJ` 开头的 **Tunnel Token**。
   - 在该隧道的 **Published application routes** 中添加你的域名（如 `agent.example.com`），Service 选 HTTP，URL 填 `http://127.0.0.1:8787`（**注意是 MCP 端口，不是 8788 面板端口**）。
   - 为该域名关闭 **Bot Fight Mode**、**WAF 质询** 和 **Cloudflare Access**，避免拦截云端模型请求。
   - 在面板「连接」页填入公网主机名和 Tunnel Token，点 **保存并连接**。
3. 点击 **检查（Check）**，一键依次诊断 **本机服务 → 隧道 → 公网访问 → OAuth 元数据**，如有 Cloudflare 错误码会给出具体排查建议。

### 第三步：在网页端 Agent 中添加

1. 复制面板顶部的 **MCP 地址**（`https://<你的域名>/mcp`，地址内不含任何密钥）。
2. 在 **Gemini 网页版（设置 → 已关联的应用 / 自定义 MCP）**、**ChatGPT Connectors** 或 **Claude 自定义集成** 中粘贴该地址，**OAuth 客户端 ID 和密钥留空**（程序内置 RFC 7591 动态客户端注册）。
3. 浏览器跳转到等待授权页后，切回本机面板点击 **允许（Allow）**（托盘图标会变红并闪烁提示）。
   - **不在电脑前？** 在浏览器授权页展开「用口令授权」，输入面板 **设置（Settings）** 页里的备用口令即可完成授权（输错一次该授权请求立即作废）。

---

## 提供的工具（4 个 pi 风格工具）

| 工具 | 用途 | 参数与关键行为 |
| :--- | :--- | :--- |
| **`read`** | 读取文本文件或查看图片 | `path`, `offset?`, `limit?`。文本带行号输出并支持分段续读；图片（`png/jpg/gif/webp/bmp`）自动缩放（默认上限 `1568px` / `1.5 MB`），按客户端自动选择编码（Gemini 用嵌入资源 `resource`，其他用标准 `image` 块）。 |
| **`write`** | 新建或覆盖文件 | `path`, `content`。自动创建父目录；严格限制在启用的读写目录内。 |
| **`edit`** | 精确文本替换 | `path`, `edits[{ oldText, newText }]`。支持单次多处修改并返回 unified diff；仅限读写目录。 |
| **`powershell`** *（Win）*<br>**`bash`** *（macOS/Linux）* | 执行命令与管理后台任务 | `command?`, `cwd?`, `wait?`, `timeout?`, `task_id?`, `kill?`。Windows 优先使用 PowerShell 7（`pwsh`），未安装时自动回退至系统自带 PowerShell 5.1 并统一 UTF-8 输出。超过 `wait`（默认 60 秒，上限 90 秒）自动转后台返回 `task_id`，可增量拉取输出或终止任务；超长输出完整保存到临时日志文件供 `read` 查看。 |

---

## 如何实现本机 Skill 与本机 MCP 支持

为了让远程工具列表始终保持 4 个、避免上下文膨胀和模型选错工具，`pi-mcp-bridge` 采用**按需发现 + 命令行桥接**机制：

### 1. 本机 Skill（`SKILL.md` 按需加载）

- **自动发现与管理**：自动检测本机已存在的常见 Skill 目录（启用工作区下的 `.agents/skills`，以及 `~/.agents/skills`、`~/.claude/skills`、`~/.codex/skills`、`~/.cursor/skills`、`~/.gemini/...`），也可在 **Skill 与 MCP** 页手动添加目录，支持按目录或单个 Skill 独立开关（同名以排在前面的来源为准）。
- **注入方式**：仅将当前**启用且生效**的 Skill 整理为精简摘要（名称、一句话描述、`SKILL.md` 路径）写入 MCP 服务器 `instructions`。模型遇到匹配任务时，先用 `read` 读取对应 `SKILL.md`，再按指引执行脚本。
- **权限联动**：只有启用的 Skill 所在目录会被动态加入 `PathGuard` 只读白名单；关闭的 Skill 即使模型猜到路径也无法读取。

### 2. 本机与远程 MCP（按需连接池 + `mcp` 命令）

- **自动发现与管理**：自动读取本机已存在的常见 Agent MCP 配置文件（Antigravity、Gemini CLI、Cursor、Windsurf、Claude Code、Claude Desktop 的 `mcpServers` JSON 格式），也支持在面板手动添加任意配置文件。支持整个配置文件或单个服务器开关，以及手动启动/停止/重启和查看工具列表。
- **按需连接池（stdio + HTTP / SSE）**：同时支持本机 `stdio` 与远程 **Streamable HTTP / Legacy HTTP+SSE** MCP 服务器（兼容 `url` / `serverUrl` / `httpUrl` / `sseUrl`、自定义 `headers` 及 `${env:VAR}` 环境变量展开、可选 `type`/`transport`，以及 Streamable HTTP 握手失败自动回退 SSE）。服务器在首次调用时按需启动/连接，空闲 15 分钟（`mcp.idleMinutes`）后自动停止释放资源。
- **shell 内置 `mcp` 命令**：每次执行命令时，后台会在环境中注入 `mcp` 命令，并通过**每次启动随机生成的独立本机密钥**访问仅限回环的 `/local/mcp/*` 接口（不能审批、不能改设置，也不暴露在公网端口）：

```powershell
mcp list                                    # 列出可用的本机 MCP 服务器
mcp tools <server>                          # 查看工具名与一句话说明
mcp schema <server> <tool>                  # 查看单个工具的完整 JSON Schema
mcp call <server> <tool> key=value count=3  # 调用工具（自动按 JSON 解析值）
mcp call <server> <tool> --args args.json   # 通过 JSON 文件传入复杂参数
mcp read <server> <uri>                     # 读取 MCP 资源
```

- 调用结果以 JSON 输出；如果本机 MCP 工具返回了图片或二进制数据，会自动保存为临时文件并打印路径，模型可直接用 `read` 查看。多个调用还可以写进同一段脚本一次跑完。

---

## 安全机制

- **OAuth 2.1 + 哈希凭据**：访问令牌（1 小时）与轮换刷新令牌（30 天）只以 SHA-256 哈希保存在 `auth.json`，随时可在 **客户端（Clients）** 页一键吊销。
- **临时访问链接**：在 **客户端（Clients）** 页创建形如 `https://<主机名>/mcp/t/<uuid>` 的链接，无需 OAuth 即可调用。默认 24 小时后过期（可选 1 小时到 7 天，或自定义小时数），之后也能随时调整有效期；吊销后立即失效。通过链接的调用仍受审批策略和暂停开关约束。链接保存在 `temp-links.json`，方便在面板里再次复制。每个链接都有 **复制提示词** 按钮，一键复制“链接 + 连接提示词”，直接粘贴到网页版 Agent 即可；提示词文字可在 **设置** 页修改。
- **分级审批策略**：支持 `完全访问`、`全部自动`、`写入和命令需确认`（默认，可选 30 分钟内放行同类操作）、`每次确认`。`完全访问` 下所有调用（包括危险命令）都直接执行，不需要任何审批。审批挂起默认 80 秒超时自动拒绝。
- **危险命令强拦截**：命中高风险规则（`rm -rf`、`Remove-Item -Recurse`、`git reset --hard`、`git push --force`、修改注册表、下载并管道执行脚本等，见 [src/policy.ts](src/policy.ts)）时，除 `完全访问` 外的所有策略都会**强制逐次确认**。
- **安全须知**：目录白名单约束 `read`/`write`/`edit` 以及命令行初始工作目录，但命令行本身以当前系统用户权限运行。请注意网页/文件中的提示注入风险，建议保持默认审批策略，离开电脑时点击 **暂停远程访问**。

---

## 从源码构建与测试

需要 **Node.js 22.19+**（构建 Windows 桌面版另需 **.NET 10 SDK**；生成 `setup.exe` 安装包另需 **Inno Setup 6**）：

```powershell
# 类型检查与完整测试
npm run typecheck
npm test

# 开发模式：快速生成轻量 pi-mcp-bridge.exe（复用当前仓库 src\ 和本机 Node）
powershell -ExecutionPolicy Bypass -File desktop\build.ps1

# 发布模式：生成自包含便携包（含 .NET 运行时、Node.js、cloudflared）、zip 和 setup.exe
powershell -ExecutionPolicy Bypass -File desktop\build.ps1 -Release
```

推送形如 `v0.2.0` 的 Git Tag 时，[.github/workflows/release.yml](.github/workflows/release.yml) 会自动跑测试、构建 `setup.exe` 与 `portable.zip` 及 `SHA256SUMS.txt` 并发布到 GitHub Releases。

## License

[MIT](LICENSE)
