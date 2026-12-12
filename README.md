<p align="center">
  <img src="assets/hero.png" alt="Oh My Pi">
</p>

<h1 align="center">Oh My Pi · LambdaExpress Fork</h1>

<p align="center">
  面向真实开发工作的终端编码代理，强化中文体验、Windows 支持、长会话稳定性与本地工作流。
</p>

<p align="center">
  <a href="https://github.com/LambdaExpress/oh-my-pi/releases"><img src="https://img.shields.io/github/v/release/LambdaExpress/oh-my-pi?display_name=tag&style=flat&colorA=222222&colorB=3FB950" alt="Fork release"></a>
  <a href="https://github.com/LambdaExpress/oh-my-pi/actions/workflows/release-code.yml"><img src="https://github.com/LambdaExpress/oh-my-pi/actions/workflows/release-code.yml/badge.svg?branch=release" alt="Release build"></a>
  <a href="packages/coding-agent/CHANGELOG.md"><img src="https://img.shields.io/badge/changelog-view-E05735?style=flat&colorA=222222" alt="Changelog"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/LambdaExpress/oh-my-pi?style=flat&colorA=222222&colorB=58A6FF" alt="License"></a>
  <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-3178C6?style=flat&logo=typescript&logoColor=white" alt="TypeScript"></a>
  <a href="https://www.rust-lang.org"><img src="https://img.shields.io/badge/Rust-DEA584?style=flat&logo=rust&logoColor=white" alt="Rust"></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/runtime-Bun-f472b6?style=flat&colorA=222222" alt="Bun"></a>
</p>

<p align="center">
  Built by <a href="https://stencil.so">Stencil Labs</a> · Fork of <a href="https://github.com/badlogic/pi-mono">Pi</a> by <a href="https://github.com/mariozechner">@mariozechner</a>
</p>

> [!IMPORTANT]
> 这是 [LambdaExpress/oh-my-pi](https://github.com/LambdaExpress/oh-my-pi) 维护的 fork。它持续同步
> [can1357/oh-my-pi](https://github.com/can1357/oh-my-pi)，并通过独立的 `code-N` GitHub Release
> 发布 fork 构建。上游 npm 包和 Homebrew tap 不包含本 fork 的专有改动。

## 这个 fork 解决什么问题

本 fork 保留 OMP 完整的编码代理能力，并重点维护以下方向：

- **简体中文界面**：终端界面、设置、命令帮助和主要交互支持 `zh-CN`，默认可跟随系统语言。
- **Windows 与 PowerShell**：提供原生 Windows 二进制、`pwsh` 工具、PowerShell SSH 主机支持，并持续修复 ConPTY、路径、进程清理和终端重绘问题。
- **长会话稳定性**：强化流式文本和工具预览、原生滚动历史、上下文压缩、会话恢复以及已完成运行的折叠与重放。
- **工作区与子代理**：维护 `omp worktree`、隔离工作区、后台任务中心、可恢复子代理和项目级 managed skills。
- **开发工具链**：集成 Language Server Protocol（LSP）、Debug Adapter Protocol（DAP）、浏览器、SSH、结构化编辑和持久化 Python/JavaScript 执行环境。
- **独立发布**：为 Linux、macOS 和 Windows 构建自包含二进制，并支持基于 `code-N` 发布序列的原地更新。

完整改动记录见 [packages/coding-agent/CHANGELOG.md](packages/coding-agent/CHANGELOG.md)。

## 发布模型

| 名称 | 用途 |
| --- | --- |
| `dev` | fork 源码安装器的默认分支，包含当前维护中的集成版本 |
| `release` | 发布分支；推送后构建并发布各平台二进制 |
| `code-N` | 单调递增的 fork 发布标签，例如 `code-4` |

已发布的 `code-N` 二进制版本格式为 `omp/X.Y.Z+code.N`：`X.Y.Z` 表示同步到的 OMP 版本，`N` 表示 fork 发布构建序号。源码安装使用 `dev` 构建标记，不属于 `code-N` 发布序列。

## 安装

### 推荐：fork 预编译二进制

安装脚本默认下载最新的 `code-N` Release；已安装 Bun 也不会改变这个默认值，或让它回退到上游 npm 包。Native addon 嵌入编译后的 omp 二进制，不需要另外安装同目录 companion assets。

fork 二进制会先按 Release 正文中的 SHA-256 校验清单验证下载内容，再替换现有安装。
显式指定 `v<version>` 引用或设置 `PI_BUILD_URL` 时，脚本才改用上游构建服务（默认
`build.stencil.so`），并按服务返回的 SHA-256 验证二进制；这不属于 fork 的 `code-N` 发布序列。
上游版本使用 `--binary --ref v<version>` 固定，PowerShell 使用 `-Binary -Ref v<version>`。

**macOS / Linux**

```sh
curl -fsSL https://raw.githubusercontent.com/LambdaExpress/oh-my-pi/release/scripts/install.sh | sh
```

**Windows PowerShell**

```powershell
irm https://raw.githubusercontent.com/LambdaExpress/oh-my-pi/release/scripts/install.ps1 | iex
```

支持的平台：

- Linux x64 / arm64
- Linux musl x64 / arm64
- macOS Intel / Apple Silicon
- Windows x64

> [!NOTE]
> Alpine Linux 需要先安装动态运行库：`apk add libstdc++ libgcc`。

安装完成后可直接更新到最新 fork 构建：

```sh
omp update
```

### 固定 fork 发布版本

以下命令以 `code-4` 为例；可在 [Releases](https://github.com/LambdaExpress/oh-my-pi/releases) 中选择其他 `code-N` 标签。

**macOS / Linux**

```sh
curl -fsSL https://raw.githubusercontent.com/LambdaExpress/oh-my-pi/release/scripts/install.sh \
  | sh -s -- --binary --ref code-4
```

**Windows PowerShell**

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/LambdaExpress/oh-my-pi/release/scripts/install.ps1))) -Binary -Ref code-4
```

### 从 fork 源码安装

源码模式克隆 `LambdaExpress/oh-my-pi`，默认使用 `dev` 分支，需要 Git、Bun 1.4.4 或更高版本及 Rust/Bazel 等 native 构建工具链。安装器可安装所需的 Bun；Git LFS 可用时会执行 `git lfs pull`。

安装器在源码 checkout 根目录执行 `bun install` 和 `bun run build:native`，再以 `OMP_RELEASE_CODE=dev` 运行 `bun --cwd=packages/coding-agent run build`。它检查真实生成的 `packages/coding-agent/dist/omp`（Windows 为 `omp.exe`），通过 staged smoke 后事务性替换安装目标；native addon 由 compile-binary 嵌入。这个流程不运行 `setup`、不创建全局 workspace link，也不从即将删除的临时 clone 安装 Bun 全局包。

**macOS / Linux**

```sh
curl -fsSL https://raw.githubusercontent.com/LambdaExpress/oh-my-pi/release/scripts/install.sh \
  | sh -s -- --source
```

**Windows PowerShell**

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/LambdaExpress/oh-my-pi/release/scripts/install.ps1))) -Source
```

指定源码分支或提交时，传入 `--ref <ref>`；PowerShell 使用 `-Ref <ref>`。

### Nix

```sh
# 临时运行
nix run github:LambdaExpress/oh-my-pi/release

# 安装到当前 profile（Nix < 2.30 使用 `nix profile install`）
nix profile add github:LambdaExpress/oh-my-pi/release
```

Flake 使用者可引用 `packages.<system>.omp`、`overlays.default`、`nixosModules.default` 或
`homeManagerModules.default`：

```nix
{
  inputs.omp.url = "github:LambdaExpress/oh-my-pi/release";

  imports = [ inputs.omp.homeManagerModules.default ];
  programs.omp = {
    enable = true;
    settings.startup.quiet = true;
  };
}
```

## 快速开始

首次运行时配置供应商、凭据和默认模型：

```sh
omp setup
omp
```

### 卸载

```sh
curl -fsSL https://raw.githubusercontent.com/LambdaExpress/oh-my-pi/release/scripts/install.sh \
  | sh -s -- --uninstall
```

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/LambdaExpress/oh-my-pi/release/scripts/install.ps1))) -Uninstall
```

卸载器移除安装器管理的独立二进制或已识别的 Bun/npm 全局包；Homebrew 安装会提示使用 `brew uninstall omp`。它不会仅凭 PATH 中出现一个 omp 可执行文件就将其删除，也不会改动其他包管理器的符号链接。Windows 同时移除安装器添加的用户 PATH 项。

普通 `--uninstall`（PowerShell：`-Uninstall`）始终保留会话、设置、凭据、缓存与工作树，包括交互运行；不会通过默认确认提示顺带删除状态。只有显式 `--purge`（PowerShell：`-Purge`）会删除 `~/.omp` 或配置的 `PI_CONFIG_DIR` / XDG 状态目录，且不能与安装模式或 `--ref` 合用。手动添加的 shell 补全与 PATH 行不由卸载器删除。`--help`（PowerShell：`-Help`）只显示选项，不安装或卸载。

常用入口：

```sh
# 单次非交互请求
omp -p "检查当前项目并指出最需要修复的问题"

# 恢复已有会话
omp --resume

# 查看命令与参数
omp --help
```

在交互界面中打开 `/settings` 可切换显示语言。`display.language` 支持：

- `auto`：跟随系统语言
- `en`：English
- `zh-CN`：简体中文

全局配置位于 `~/.omp/agent/config.yml`，项目配置位于 `<project>/.omp/config.yml`。

### Shell 补全

```sh
# zsh
eval "$(omp completions zsh)"

# bash
eval "$(omp completions bash)"

# fish
omp completions fish > ~/.config/fish/completions/omp.fish
```

## 核心能力

### 终端编码代理

- 交互式 TUI、单次打印模式、RPC、ACP 和可嵌入 TypeScript SDK。
- 会话持久化、恢复、分支、上下文压缩、运行折叠和原生滚动历史。
- 多模型角色、凭据轮换、fallback chain、自定义 OpenAI/Anthropic 兼容供应商。
- 规则、skills、扩展、slash commands、MCP 和项目级配置发现。

### 文件、代码与运行时

- `read`：读取文件、目录、压缩包、SQLite、PDF、Notebook、URL、`ssh://` 与内部 URI。
- `edit` / `write`：Hashline 增量编辑、文件写入、远程 SSH 目标与冲突解决。
- `grep` / `glob` / `ast_grep` / `ast_edit`：文本、路径和语法结构搜索与改写。
- `lsp`：定义、引用、类型、诊断、重命名、文件重命名和 code actions。
- `debug`：断点、单步、线程、调用栈、变量、内存和 DAP 自定义请求。
- `bash` / `pwsh` / `eval`：持久 shell、PowerShell，以及可回调工具的 Python 和 JavaScript 内核。

### 协作与自动化

- `task`：并行子代理、结构化结果和隔离工作区。
- Agent Hub（`Alt+A`）、`wait` 与 `proc://`：后台任务、进程监督和代理间通信。
- `todo` / `ask`：阶段任务跟踪与结构化交互确认。
- `browser` / `computer`：真实 Chromium、Browser Relay 和桌面自动化。
- `web_search` / `github` / `ssh`：联网检索、GitHub 操作和远程主机执行。
- `retain` / `recall` / `reflect` / `learn`：可选的长期记忆与 managed skills。

## 官方 19.4.11 架构

当前 fork 采用官方 19.4.11 的分层架构，同时在这些边界上保留 fork 扩展：

- **入口层**：同一 Agent/Session 引擎服务交互式 TUI、`omp -p`、TypeScript SDK、NDJSON RPC 与 ACP；编辑器能力通过 ACP 的文件、终端和权限接口接入。
- **代理层**：`packages/agent` 维护模型无关的循环和工具执行，`packages/coding-agent` 负责会话、转录、工具编排与产品界面；`task`、Agent Hub、advisor 和隔离工作区共享统一生命周期。运行中的 pause 与完成是不同边界，队列后续消息不抢占当前流式组件。
- **终端层**：`packages/tui` 使用 reactive signals 与 JSX，同一节点树既能绘制终端行，也能交给原生 TSP renderer；coding-agent 负责语义转录。fork 保留中文界面、工具单行摘要、已完成运行折叠、Inject/skill 提示、全局转录重放与 resize rebuild，折叠不改变模型上下文。
- **原生层**：JavaScript 包仍为 `@oh-my-pi/pi-natives`，Cargo addon 为 `omp-natives`（`crates/natives`），Rust library 标识仍为 `pi_natives`。它聚合 `omp-shell`、`omp-ast`、`omp-edit`、`omp-iso`、`omp-voice`、`omp-xfs` 等真实 crate；搜索、AST、PTY、shell、媒体和 Windows 路径/进程适配继续走原生边界。
- **工具层**：低频工具在 `tools.commands` 开启时挂载为 Bash 命令，使用 `<tool> --help` 读取 schema 派生的用法；扩展参考文档通过 `help://<tool>/<topic>` 按需读取。`ask` 使用 HTML 表单，推荐值由 `checked` / `selected` / `value` 指定。fork 保留 SSH 会话与传输、GitHub Actions run-watch、安全扫描，以及失败/中止结果的真实调用参数与展示。
- **守护进程层**：每用户一个全局 daemon，管理按 scope/identity 隔离的服务、共享 MCP/LSP、浏览器与其他原生能力；会话租约和取消只影响自己的资源。`proc://` 管理服务与后台工作，模式变化不重启进程或替换输入输出通道。

架构细节见 [coding-agent 开发指南](packages/coding-agent/DEVELOPMENT.md)、[TUI runtime internals](docs/tui-runtime-internals.md) 和 [TUI core renderer](docs/tui-core-renderer.md)。

## 日常工作流

![omp TUI with TypeScript and Biome language servers active.](assets/lspv.webp)

_[Read the LSP config docs](docs/lsp-config.md)_

### 03 · Drives a real debugger

A C binary segfaults: the agent attaches lldb, steps to the bad pointer, reads the frame. A Go service hangs: it attaches dlv and walks the goroutines. A Python process is wedged: debugpy, pause, inspect, evaluate. Most agents are still sprinkling print statements.

![omp TUI: a live lldb-dap session against a native binary at /tmp/omp-native/demo. Adapter=lldb-dap, Status=stopped, Frame=xorshift32, Instruction pointer 0x10000055C, Location demo.c:6:10. Debug scopes and Debug variables cards show locals (x = 57351) and the agent confirms the math: x went from 7 → 57351 (= 7 ^ (7<<13)).](https://cdn.stencil.so/omp/clips/dap-poster.webp)

_[Watch the capture ↗](https://cdn.stencil.so/omp/clips/dap.mp4)_

### 04 · Time-traveling stream rules

Your rules sit dormant until the model goes off-script. A regex match aborts the stream mid-token, injects the rule as a system reminder, and retries from the same point. You get course-correction without paying context tax on every turn. Injections survive compaction, so the fix sticks.

![omp TUI: agent reading src.rs and about to write Box::leak when the request aborts (red `Error: Request was aborted`), an amber `⚠ Injecting rule: box-leak` card injects the rule body `Don't reach for Box::leak in production code paths`, and the agent then course-corrects by proposing `Arc<str>` and asking the user to confirm.](https://cdn.stencil.so/omp/clips/ttsr-poster.webp)

_[Watch the capture ↗](https://cdn.stencil.so/omp/clips/ttsr.mp4)_

### 05 · First-class subagents

Split a job across workers and get typed results back. `task` can fan out into isolated worktrees, each worker has its own granted tool surface, and a structured final `yield` carries the complete schema-validated result. The parent owns integration and resolves real conflicts; isolation is not a promise that sibling edits cannot conflict.

![omp TUI showing `task` spawning two subagents `ComponentsExports` and `RoutesExports`, the constraints block requiring an IRC DM between peers, the per-subagent status cards with cost and duration, and a final Findings section listing both exports plus an honest 'IRC coordination note' about a one-sided handshake.](https://cdn.stencil.so/omp/clips/irc-poster.webp)

_[Watch the capture ↗](https://cdn.stencil.so/omp/clips/irc.mp4)_

Watch the fan-out while it runs: `Alt+A` opens [Agent Hub](docs/agent-hub.md), where the roster shows current activity and usage for every subagent. Open one to read its live transcript, type a steering message, revive a parked worker, or kill a stuck one without aborting the parent session.

### 06 · A second model, watching every turn.

Pair a reviewer model to the 'advisor' role and it reads every turn the main agent takes, injecting notes inline — a quiet aside, a concern, or a hard blocker. It runs on its own context and its own model, so it catches what the doer rushed past. The main agent sees the note and course-corrects, or tells you why it won't.

![omp TUI: /advisor status shows the advisor running on openai-codex/gpt-5.5; after the main agent scopes a catch to ENOENT instead of swallowing every error, an amber 'Advisor 1 note (concern)' card warns the fix no longer matches the user's literal acceptance criterion.](https://cdn.stencil.so/omp/clips/advisor-poster.webp)

_[Watch the capture ↗](https://cdn.stencil.so/omp/clips/advisor.mp4)_

### 07 · Hand someone the link, they're in.

/collab puts your live session on a relay and hands back a link — and a QR. A teammate joins from another terminal with omp join, or just opens it in a browser. Share read-write to pair on the same agent, or /collab view for a read-only link anyone can watch but no one can steer. Frames are sealed client-side; the relay never sees your keys.

![omp TUI: /collab view prints 'Collab session started!' with an omp join command, a my.omp.sh browser link, the note 'Anyone with this link can watch the session but cannot prompt the agent', and a large scannable QR code.](https://cdn.stencil.so/omp/clips/collab-poster.webp)

_[Watch the capture ↗](https://cdn.stencil.so/omp/clips/collab.mp4)_

### 08 · Read a pdf on arxiv, why not?

web_search chains twenty-five ranked providers and hands whatever URLs it finds straight to read. Arxiv PDFs, GitHub pages, Stack Overflow threads come back as structured markdown with anchors intact — the same tool surface you use on local files. Cite, follow, quote, never lose where you came from.

![omp TUI: web_search returns 10 ranked Perplexity sources for inference-time compute scaling, the agent picks an arxiv paper, calls read https://arxiv.org/pdf/2604.10739v1, and summarizes the paper's headline result with real numbers.](https://cdn.stencil.so/omp/clips/web-poster.webp)

_[Watch the capture ↗](https://cdn.stencil.so/omp/clips/web.mp4)_

### 09 · Unapologetically native. Even on Windows.

Other agents shell out to rg, grep, find, and bash. On many machines those binaries don't exist, and on the ones where they do, every call costs a fork-exec round-trip. omp links the real implementations into the process. ripgrep, glob, find: in-process. The bash is our own bash 5.3 engine — with sessions that survive across calls, and 58 command-line utilities (ls, sed, sort, xargs, even jq) ported into the builtins crate and run in-process, zero fork/exec. The same omp binary runs on macOS, Linux, and Windows — no WSL bridge.

### 10 · Code review with priorities and a verdict

Get a clear verdict on whether the change ships, with every issue ranked P0 through P3 and scored for confidence. [/review](docs/slash-command-internals.md#15-bundled-command-note-review) spawns dedicated reviewer subagents that sweep branches, single commits, or uncommitted work in parallel. You tackle what blocks release first; nothing important hides in a wall of prose.

Want to steer the review yourself? `/annotate code-review` opens the diff so you can pin notes to lines before the reviewers run. `/annotate` also takes the latest reply, a session message, a file, or quoted text and pastes your notes into the prompt. See [`/annotate`](docs/slash-command-internals.md#12-bundled-command-note-annotate).

### 11 · Hashline: edit by content hash

Perfect edits, fewer tokens. The model points at anchors instead of retyping the lines it wants to change, so whitespace battles and string-not-found loops just stop happening. Edit a stale file and the anchors diverge — we reject the patch before it corrupts anything. Grok 4 Fast spends 61% fewer output tokens on the same work.

### 12 · GitHub is just another filesystem

Other harnesses bolt on gh_issue_view, gh_pr_view, gh_search — each with its own parameters the agent has to learn and you have to debug. We skipped that. read already handles paths; PRs are paths. One interface to teach the model, one surface to keep correct.

### 13 · Memory the agent curates

The agent remembers your codebase between sessions. It writes facts mid-run with retain, captures reusable lessons with learn, pulls them back with recall, and compresses each session into a mental model that loads on the first turn of the next one. Pick the engine with `memory.backend` — local, Hindsight, or Mnemopi. Project-scoped by default, so what it learns about this repo stays with this repo.

### 14 · ACP: editor-drivable agent

Run omp inside Zed and you get the same agent you drive from the terminal — reading the buffer you're actually looking at, writing through the editor's save path, spawning shells in the editor's terminal. Destructive tools pause for a permission prompt you can answer once and forget. No bridge, no plugin, no second brain to keep in sync.

### 15 · Works with what your repo already has

omp reads the project files your team already committed in their native shape — `AGENTS.md`, `CLAUDE.md`, `.claude/` skills, commands and MCP servers, Codex `.codex/config.toml` and skills, OpenCode `opencode.json`, and `.agents/`. Your home directory stays yours: omp never reads another tool's `~/` config, and if you used to opt into it, a one-time prompt offers to copy or symlink it into `~/.omp/agent`.

### 16 · omp commit: atomic splits, validated messages

omp reads the working tree through git_overview, git_file_diff, and git_hunk, then splits unrelated changes into atomic commits ordered by their dependencies. Cycles are rejected before anything is written. Source files score above tests, docs, and configs, so the headline commit is the one that matters. Lock files are excluded from analysis entirely.

### 17 · Read PRs. _Walk skills._ Pull JSON out of subagents.

Internal schemes — `pr://`, `issue://`, `agent://`, `skill://`, `ssh://`, and the rest — resolve through the tools that support each scheme. `read pr://1428` and local file reads share one interface; `grep` can walk a diff as a search scope. `agent://<id>/findings/0/path` extracts a field from a subagent's JSON output.

### 18 · Conflict resolution, made easy.

Each merge conflict becomes one URL. The agent writes `@theirs`, `@ours`, or `@base` to `conflict://N` and the file resolves cleanly. Bulk form: `conflict://*`.

![omp TUI: ✓ Read src/session.ts (⚠ 1 conflict), then ✓ Write conflict://1 · 1 line with content @theirs, then a confirmation 'Resolved.'](https://cdn.stencil.so/omp/clips/conflict-poster.webp)

_[Watch the capture ↗](https://cdn.stencil.so/omp/clips/conflict.mp4)_

### 19 · Preview, then accept.

`ast_edit` returns a _(proposed)_ card with the replacement count. The change is staged. The agent runs `resolve "<reason>"`; the TUI turns it into an **Accept** card and the disk move happens — atomic, all or nothing.

![omp TUI: ✓ AST Edit: console.log($X) (proposed) 3 replacements · 1 file, then ✓ Accept: 3 replacements in 1 file (AST Edit), followed by 'Applied 3 replacements in src/auth.ts.'](https://cdn.stencil.so/omp/clips/codemod-poster.webp)

_[Watch the capture ↗](https://cdn.stencil.so/omp/clips/codemod.mp4)_

### 20 · Drives a _real browser_. _Or your Slack?_

Eval's `browser.open(...)` returns a tab handle with direct navigation, inspection, interaction, and element helpers; `tab.run(...)` handles custom JavaScript. It drives Chromium or Electron in an isolated tab runtime. Stealth is on by default, while the browser relay can adopt Chrome tabs you already have open without stealing focus.

### 21 · Hands on the desktop itself

Eval's `computer` helpers — `computer.window(...)`, `win.screenshot()`, `win.ax()`, `el.press()`, plus `computer.run(fnOrCode, options)` for multi-step scripts — control the real host: enumerate windows and displays, capture screenshots, send native input, walk the OS accessibility tree, and use the clipboard. It exposes no browser DOM.

## Whatever the task needs, _it's already in the box_.

Core tools live in the same namespace as `read` and `bash`. Pin the active set with `--tools read,edit,bash,…`; rarely used discoverable tools mount as bash commands when `tools.commands` is enabled — run `<tool> <args>` with the bash tool, and `<tool> --help` for schema-derived usage instead of schemas shipped on every request.

**Files & search**

- `read` — files, dirs, archives, SQLite, PDFs, notebooks, URLs, remote `ssh://` paths, and internal `://` schemes through one path.
- `write` — create or overwrite a file, archive entry, or SQLite row.
- `edit` — hashline patches with content-hash anchors and stale-anchor recovery.
- `ast_edit` — structural rewrites previewed before apply, via ast-grep.
- `ast_grep` — structural code queries over 50+ tree-sitter grammars.
- `grep` — regex over files, globs, and internal URLs.
- `glob` — glob-based path lookup; reach for `grep` when you need content matches.

**Runtime**

- `bash` — workspace shell with 46 in-process coreutils, optional PTY, and background-job dispatch.
- `eval` — persistent Python and JavaScript cells with shared prelude and tool re-entry.

**Code intelligence**

- `lsp` — diagnostics, navigation, symbols, renames, code actions, raw requests.
- `debug` — drive a DAP session — breakpoints, stepping, threads, stack, variables.
- `security_scan` — plan and run native security reviews; drives Codex Security cloud scans.

**Coordination**

- `task` — fan out subagents in parallel, optionally workspace-isolated.
- `wait` — block until the next background result, peer message, or steering interrupt; message peers and control jobs via `agent://` and `proc://`.
- `todo` — ordered mutations over the session todo list with phase tracking.
- `ask` — HTML form follow-ups (radios, checkboxes, selects, text) for interactive runs.

**Desktop & web**

- Eval `browser` namespace — real tabs over Chromium/WebKit, CDP-attached apps, or your own Chrome via the relay.
- Eval `computer` namespace — host windows, screenshots, native input, AX tree and clipboard.
- `web_search` — one query across configured providers, returning answer plus citations.
- `github` — GitHub CLI ops — repo, PR, issues, code search, Actions run-watch.
- `generate_image` — generate or edit raster images via Gemini, GPT, or xAI Grok image models.
- `tts` — text-to-speech via xAI Grok Voice — five built-in voices, WAV or MP3.

**Memory & skills**

- `checkpoint` — mark conversation state for a later collapse-and-report.
- `rewind` — prune exploratory context, keep a concise report.
- `retain` — queue durable facts into the active memory bank.
- `recall` — search the memory bank for raw memories.
- `reflect` — synthesize an answer over the bank.
- `memory_edit` — update, forget, or invalidate stored memories by id.
- `learn` — capture a reusable lesson; optionally promote it into a managed skill.
- `manage_skill` — create, update, or delete an isolated managed skill.

Setting-gated, off by default: `github`, `security_scan`, `generate_image`, `tts`, `checkpoint`, `rewind`, and the memory tools (`retain`/`recall`/`reflect`/`memory_edit`, per `memory.backend`).

[Full reference →](https://omp.sh/docs/tools)

### Prompt controls

Standalone, lowercase words opt a turn into specialized agent behavior:

- `ultrathink` — request careful multi-step reasoning and the highest supported automatic thinking effort.
- `chillax` — request brief reasoning; on models with per-message effort, drop thinking to the lowest effort, even mid-turn.
- `orchestrate` — run substantial independent work through parallel subagents and verify each phase.
- `workflowz` — build a deterministic multi-subagent workflow with the active `task` tool.

They trigger only in prose, not inside code spans, fenced code blocks, XML/HTML sections, identifiers, or paths. See [Magic keywords](docs/magic-keywords.md) for exact matching rules and configuration.

### Session controls

Slash commands shift how a whole session runs:

- `/vibe` — enter [Vibe mode](docs/vibe-mode.md): act as a director driving persistent `fast`/`good` worker sessions with a `read`-only toolset.
- `/fresh` — reset the provider stream state (stale prompt cache, wedged stream) without changing the local transcript. See [Session operations](docs/session-operations-export-share-fork-resume.md#fresh).

## Sixty-plus providers, a thousand models, _one /model away_.

Nine roles route work by intent. `default` for normal turns. `smol` for cheap subagent fan-out. `slow` for deep reasoning. `plan` for plan mode. `commit` for changelogs. Plus `vision`, `task`, `advisor`, and `tiny` for their namesakes. Override at launch with `--smol`, `--slow`, or `--plan`; cycle through the configured models for the active role with `Ctrl+P`. Swap the active model mid-session with the `/model` slash command.

Auth tags below: `oauth` signs in with your provider account, `plan` routes through a coding-plan subscription, `local` runs against a local server with the key optional.

### Frontier APIs

Direct APIs and gateways. Mix providers per role.

Anthropic `oauth` · OpenAI · OpenAI Codex `oauth` · Google Gemini · Google Vertex · xAI · SuperGrok `oauth` · DeepSeek · Mistral · Groq · Cerebras · SambaNova · Fireworks · Together · Modular · Baseten · Chutes · DeepInfra · ArkaneCloud · Hugging Face · NVIDIA · Meta · Inception · Amazon Bedrock · Azure OpenAI · SiliconFlow · GMI Cloud · CoreWeave · Sakana AI · Command Code · Charm Hyper · StepFun · Helmcode · OpenRouter · Synthetic · Vercel AI Gateway · Cloudflare AI Gateway · Wafer Serverless · Scaleway · Otari · Refuseless · Verda

### Coding plans

Subscription-routed. `/login` attaches the session.

Cursor `oauth` · GitHub Copilot `oauth` · GitLab Duo · Devin `oauth` · Kiro `oauth` · Kimi Code `plan` · Moonshot · MiniMax Coding Plan `plan` · MiniMax Coding Plan CN `plan` · Alibaba Coding Plan `plan` · Qwen Portal `oauth` · Z.AI / GLM Coding Plan `plan` · Zhipu Coding Plan `plan` · Xiaomi MiMo · Qianfan · Umans `plan` · NanoGPT · Novita · Venice · Kilo · ZenMux · OpenCode Go · OpenCode Zen

### Run it yourself

OpenAI-compatible `/v1/models`. Local instances skip the key.

Ollama `local` · Ollama Cloud · LM Studio `local` · llama.cpp `local` · vLLM `local` · LiteLLM · Bifrost

### Custom OpenAI-compatible providers

Define custom providers in `~/.omp/agent/models.yml`:

```yaml
providers:
  local:
    baseUrl: http://127.0.0.1:8000/v1
    api: openai-completions
    apiKey: dummy
    models:
      - id: example-model
        name: Example Model
        contextWindow: 100000
        maxTokens: 32000
```

验证发现结果并完成默认模型设置：

```sh
omp models local
omp setup
```

也可以在 `~/.omp/agent/config.yml` 中直接指定角色模型：

```yaml
modelRoles:
  default: local/example-model
```

### 模型路由

- **自定义供应商**：在 `~/.omp/agent/models.yml` 中声明兼容 `openai-completions`、`openai-responses`、`openai-codex-responses`、`azure-openai-responses`、`anthropic-messages`、`bedrock-converse-stream`、`google-generative-ai`、`google-vertex`，或 judge API `typesafe`、`openrouter-decisions`、`openai-decisions`、`workers-ai-systemone` 的服务。
- **回退链**：通过 `retry.fallbackChains` 为角色或模型配置有序候选；主模型遭遇 429 或配额限制时，后续候选接管当前 turn，冷却期结束后可恢复主模型。
- **按路径选模**：为 `enabledModels` 和 `disabledProviders` 条目添加 `path:` 前缀，将模型策略限定到指定路径及其子目录，不改动全局策略。
- **凭据轮换**：同一供应商可配置多把 API key，运行时保留会话亲和性，并按凭据独立退避和轮换。

### 长上下文与订阅用量

模型目录的 KDL `long-context-input-threshold N` 映射到可选的 `Model.longContextInputThreshold`。价格层声明的 `cost.longContext.inputThreshold` 优先于通用字段；明确窗口与 KDL 上限仍是权威，不按模型 ID 在 TypeScript 中硬编码阈值。具体配置与优先级见 [模型文档](docs/models.md) 和 [compat rules](packages/catalog/src/compat/rules/README.md)。

`experimental.firstTurnAnchor` 默认关闭。新建顶层会话的首个含用户内容的主代理 provider 请求会消耗资格，即使它不是 DeepSeek，也不会在后续切换模型时迟到触发。符合 DeepSeek-family 条件且真实 Bash/已授予的 edit 可用时，首请求临时使用 Minimal Bash/inline-edit 工具表与单行 system prompt；首个锚定主 stream 以 `maxTokens: 256000` 请求最大输出预算，供应商/模型的 wire 规则仍适用，之后恢复完整配置。缺少权限或工具时明确跳过，不补造执行能力。已有助手历史的恢复会话、子代理不使用它，side/advisor 请求不消耗资格。精简投影不写回会话历史。

`/usage show` 显示 Codex 额外点数余额，并保留接口提供的本地/云端请求预估与单独的重置次数。余额没有订阅窗口的总量、重置日或到期日，界面不混用这些字段。

### 中文与长会话显示

`display.language` 支持 `auto`、`en`、`zh-CN`；`display.foldToolRows` 控制单行工具摘要，`display.collapseCompletedRuns` 控制已完成运行折叠。`Alt+Shift+O` 切换工具单行显示，`Alt+O` 切换已完成运行，`Alt+Shift+H` 控制链接提示。工具、custom/extension/MCP 调用及 grouped Read、Inject、skill、TTSR、todo 和迟到诊断走统一显示边界；英文工具名称 `Read` 与 `SSH Transfer` 不翻译。展开后仍可读取完整内容，模型历史与任意工具 payload 不因 UI 折叠或翻译而重写。

`goal.askAutoSelect` 只让启用且处于 `active` 状态的目标问题在 60 秒无操作后提交当前推荐值；输入、粘贴、指针操作与嵌套编辑重置倒计时，手动回答优先。普通问题保持 `ask.timeout`，计划审批从不自动选择。

## Twenty-five backends. _One tool the agent already knows_.

`web_search` is built in, not bolted on. `auto` walks a twenty-five-provider chain; pin one by name if you already pay for it. Behind every hit, site-aware extraction turns GitHub, registries, arXiv, Stack Overflow, and docs into structured markdown — anchors and link targets survive.

### Search providers

Twenty-five backends. Pin one, or let `auto` walk the chain in order.

| provider     | auth                                      |
| ------------ | ----------------------------------------- |
| `auto`       | chain                                     |
| `perplexity` | `PERPLEXITY_API_KEY` (anonymous fallback) |
| `gemini`     | oauth                                     |
| `anthropic`  | oauth                                     |
| `codex`      | oauth                                     |
| `xai`        | oauth or `XAI_API_KEY`                    |
| `zai`        | `ZAI_API_KEY`                             |
| `exa`        | `EXA_API_KEY` (or mcp)                    |
| `tinyfish`   | `TINYFISH_API_KEY`                        |
| `keenable`   | `KEENABLE_API_KEY` (keyless fallback)     |
| `sofya`      | `SOFYA_API_KEY`                           |
| `jina`       | `JINA_API_KEY`                            |
| `kagi`       | `KAGI_API_KEY`                            |
| `tavily`     | `TAVILY_API_KEY`                          |
| `firecrawl`  | `FIRECRAWL_API_KEY` (keyless fallback)    |
| `brave`      | `BRAVE_API_KEY`                           |
| `kimi`       | `/login kimi-code` or search key          |
| `parallel`   | `PARALLEL_API_KEY`                        |
| `synthetic`  | `SYNTHETIC_API_KEY`                       |
| `searxng`    | self-hosted                               |
| `duckduckgo` | no key                                    |
| `startpage`  | no key                                    |
| `google`     | no key (browser)                          |
| `ecosia`     | no key (browser)                          |
| `mojeek`     | no key (browser)                          |
| `public`     | no key (all of the above, consolidated)   |

Exa also accepts a stored API key through `/login exa`; explicit keyless selection uses the public MCP fallback.

### Specialised handlers

The agent gets structured content, not stripped HTML.

- **Code hosts** — github, gitlab
- **Package registries** — npm, PyPI, crates.io, Hex, Hackage, NuGet, Maven, RubyGems, Packagist, pub.dev, Go packages
- **Research sources** — arxiv, semantic scholar
- **Forums** — stack overflow, reddit, hn
- **Docs** — mdn, readthedocs, docs.rs

Pages convert to markdown with link structure intact. The agent can cite, follow, and quote without losing anchors.

### Security databases

Vuln lookups answer with vendor data, not blog summaries.

- **NVD** — national vulnerability database
- **OSV** — open source vuln feed
- **CISA KEV** — known exploited vulns

[`web_search` reference ↗](https://omp.sh/docs/tools#web_search)

## Rust 原生能力

JavaScript 入口保持 `@oh-my-pi/pi-natives`；Cargo addon 是 `omp-natives`，library 标识是 `pi_natives`。平台构件提供 macOS、Linux 与 Windows 原生运行，x64 使用运行时 CPU-feature dispatch。Shell 使用自有 Bash 5.3 引擎；coreutils、findutils、jq、grep/rg、fd、diff 与 moreutils 通过进程内 builtins 调度。

| Crate | 职责 |
| --- | --- |
| `omp-natives` | N-API 聚合、媒体/图像、语法高亮、ANSI 文本、BPE token 计数、PTY 与桌面入口 |
| `omp-shell` | Bash 5.3 parser/VM、持久会话、进程树、PTY 与 shell filesystem |
| `omp-builtins` | 进程内命令行工具与 ps/top/pgrep/pkill/pidwait 等进程工具 |
| `omp-xfs` | 并行 ignore-aware 遍历、目录缓存、glob 与内容搜索 |
| `omp-vfs` | 注入式异步 filesystem、宿主快速路径与保留 URL 身份的路径操作 |
| `omp-edit` | Hashline/patch 解析、唯一完整匹配、staging、流式预览与原子应用 |
| `omp-diff` | Myers/行/词 diff 与 structured patches |
| `omp-ast` | tree-sitter/ast-grep、结构匹配、代码摘要与 block 解析 |
| `omp-iso` | APFS、btrfs/ZFS、reflink、overlayfs、Windows block clone/ProjFS 与工作树隔离 |
| `omp-vcs` | Git/Jujutsu 的统一发现与版本控制操作 |
| `omp-predict` | ngram、SmolLM 与平台拼写支持的补全 |
| `omp-voice` | 音频采集/播放、Opus 与 WebRTC |
| `omp-web` | HTML 选择/渲染与 sans-I/O URL reader |

原生模块还覆盖窗口/显示器枚举、截图、输入与 AX tree，clipboard、SIXEL、snapcompact、外观/电源管理、进程清理、profiling 与文件锁。策略、权限、取消和结果展示由对应宿主边界负责，不把原生功能视为绕过权限的通道。

完整 crate/消费者地图见 [Native Crates](docs/native-crates.md)；JS 包边界见 [natives binding contract](docs/natives-binding-contract.md)。

## Four entry points: _interactive_, _one-shot_, RPC, and ACP.

Same engine, four wrappers. `omp` runs the TUI. `omp -p` answers a single prompt and exits. The Node SDK embeds the session in your process. `omp --mode rpc` and `omp acp` hand the wheel to another program over stdio.

### Interactive — when in doubt, the agent asks

The TUI is the default surface. Tool calls render as cards, edits preview before they land, and ambiguity routes through the `ask` tool — a form the agent can put up mid-turn, with its recommendation preselected. The keyboard handles the rest.

The same forms surface over ACP as elicitations, so editors get them without writing a dialog.

![omp TUI showing a multi-select field of an ask form.](assets/ask.webp)

### SDK — embed in Node

`@oh-my-pi/pi-coding-agent`

Node and TypeScript hosts pull the engine in directly. The package exposes `ModelRegistry`, `SessionManager`, `createAgentSession`, and `discoverAuthStorage`; the session emits typed events you subscribe to.

```ts
import { ModelRegistry, SessionManager, createAgentSession, discoverAuthStorage } from "@oh-my-pi/pi-coding-agent";

const auth = await discoverAuthStorage();
const models = new ModelRegistry(auth);
await models.refresh();

const { session } = await createAgentSession({
	sessionManager: SessionManager.inMemory(),
	authStorage: auth,
	modelRegistry: models,
});
await session.prompt("list .ts files");
```

### RPC — drive over stdio

`omp --mode rpc`

For non-Node embedders, or when you want process isolation. NDJSON commands in, response and event frames out; each prompt ends with its own `prompt_result`. `--mode rpc-ui` adds tool cards, selectors, and dialogs as `extension_ui_request` frames the host must answer; `--no-ui` keeps even extension dialogs off the wire for hosts with no UI.

```
$ omp --mode rpc --no-session
> {"id":"r1","type":"prompt","message":"list .ts files"}
< {"id":"r1","type":"response", ...}
> {"id":"r2","type":"set_model","provider":"anthropic","modelId":"sonnet-4.5"}
> {"id":"r3","type":"abort"}
```

### ACP — speak to editors

`omp acp`

The [Agent Client Protocol](https://github.com/zed-industries/agent-client-protocol) over JSON-RPC. When the editor advertises capabilities, tool I/O routes through it and writes are gated by `session/request_permission`.
On SIGTERM or SIGHUP, `omp acp` records its active turn as interrupted. `omp --restore` can resume it.

| omp tool     | ACP route                           |
| ------------ | ----------------------------------- |
| `bash`       | `terminal/create + terminal/output` |
| `read`       | `fs/read_text_file`                 |
| `write`      | `fs/write_text_file`                |
| `edit, bash` | `session/request_permission`        |

Full reference: [omp.sh/docs/sdk](https://omp.sh/docs/sdk).

## A harness worth keeping is one you _don't_ outgrow.

Pick it up at **[omp.sh](https://omp.sh)**.

omp is a fork of [Pi](https://github.com/badlogic/pi-mono) by [Mario Zechner](https://github.com/mariozechner), rewritten as a coding-first surface: sessions, subagents, slash commands, extensions — all TypeScript, all MIT, all on [GitHub](https://github.com/can1357/oh-my-pi). Shape it from config, hook it from outside, or read the source when you need to.

### Primitives

An extension is a TypeScript module. Same tool API, same slash-command registry, same hotkey table, same TUI primitives the built-ins use. Nothing is reserved.

### Discovery

omp picks up project-level context, skills, commands, and MCP servers from `.claude`, `.codex`, `.opencode`/`opencode.json`, `.agents`, and standalone `AGENTS.md`/`CLAUDE.md`. Other tools' home-directory config is never read.

### Extensibility

Ask omp to write the piece you're missing, then `/reload-plugins`. Keep it local, ship it in a `marketplace`, or publish it to npm.

## Philosophy

omp is a fork of [pi-mono](https://github.com/badlogic/pi-mono) by [Mario Zechner](https://github.com/mariozechner), extended with a batteries-included coding workflow.

Key ideas:

- Keep interactive terminal-first UX for real coding work
- Include practical built-ins (tools, sessions, branching, subagents, extensibility)
- Make advanced behavior configurable rather than hidden

### Project inputs and trust

Opening a repository loads its project inputs by design: settings, extensions, hooks, tools, commands, skills, rules, and project MCP configuration. To exclude project `.mcp.json` for one invocation, pass `--config <file>` pointing at a YAML overlay with nested keys (a flat `mcp.enableProjectConfig: false` line is ignored):

```yaml
mcp:
   enableProjectConfig: false
```

Use `--no-extensions` to skip ambient extension discovery; or use `--trusted-extension /absolute/path/to/file.ts` for an exact extension allowlist. `--no-tools` disables built-in tools, but project tool modules remain a separate discovery surface. These flags narrow inputs without changing the repository-trust model.

---

## Development

### 环境要求

- Bun 1.4.4 或更高版本
- Git
- 构建 Rust/N-API addon 所需的 Rust、Bazel 与平台编译工具链

### Getting started from source

Fresh clones need both workspace dependencies and the local Rust/N-API addon before the source CLI can start.

```sh
git clone --branch dev https://github.com/LambdaExpress/oh-my-pi.git
cd oh-my-pi
bun run setup
bun run dev
```

`bun run setup` 安装 workspace 依赖、构建 native addon，并链接本地 `omp`。修改 Rust crates 或
`packages/natives` 后重新运行：

```sh
bun run build:native
```

### Nix 构建

`nix build .#omp` 构建可分发包。Wayland screencast 默认关闭，可用 `omp.override { withWaylandScreencast = true; }` 启用。发布默认使用 fat LTO；本地重建可用 `omp.override { withFatLto = false; }` 改用 thin LTO。Rust 依赖和 native addon 分别构建，因此 Rust 修改复用已编译依赖，TypeScript 修改复用 addon。依赖变更后使用 `bun run gen:nix` 从 `bun.lock` 更新 `nix/bun.nix`；发布流程也会生成它。

### 验证

根据改动范围选择最低成本的检查：

```sh
# TypeScript 与工具配置检查
bun run check:ts

# CLI 入口与 worker host 冒烟测试
bun run ci:test:smoke

# TypeScript 测试桶
bun run test:ts

# 完整检查
bun run check
```

单个 coding-agent 测试文件：

```sh
bun --cwd=packages/coding-agent test test/<file>.test.ts
```

架构、目录地图和贡献约定见
[packages/coding-agent/DEVELOPMENT.md](packages/coding-agent/DEVELOPMENT.md) 与 [CONTRIBUTING.md](CONTRIBUTING.md)。

#### Apple Silicon Nix 构建

Apple Silicon 的 `nix build .#omp` 使用 nixpkgs Swift 编译器与 `apple-sdk_27` 构建 Apple Foundation Models bridge，不使用宿主 Xcode/Command Line Tools，也不在失败时发布缺失 bridge 的包。两者只参与构建；运行仍需 macOS 27+、符合条件的设备以及开启 Apple Intelligence。显式不构建 bridge 时使用 `omp.override { withAppleFm = false; }`。

## 仓库结构

| 路径 | 职责 |
| --- | --- |
| `packages/coding-agent` | `omp` CLI、会话、工具、TUI 模式、MCP、扩展和 prompts |
| `packages/agent` | 与供应商无关的 Agent 循环、状态和工具执行 |
| `packages/ai` | 模型供应商客户端、流式响应、认证与重试 |
| `packages/catalog` | 模型目录、供应商描述和模型能力解析 |
| `packages/tui` | 差分终端渲染器与 UI 组件 |
| `packages/natives` / `crates/*` | Rust/N-API 原生能力、shell、AST、搜索和桌面集成 |
| `packages/collab-web` | 协作会话 Web 客户端与 relay |
| `packages/tauri-shell` | Windows/macOS/Linux 桌面壳，通过真实 `rpc-ui` desktop host 连接同一 AgentSession |
| `packages/utils` | 日志、流、路径、进程和环境等共享工具 |
| `python/omp-rpc` / `python/robomp` | Python RPC 客户端与 Robomp 服务 |

## Fork 与上游

本仓库的代码来源关系：

| Package                                                                       | Description                                                                 |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| **[@oh-my-pi/collab-web](packages/collab-web)**                               | Browser guest client, mock host, and local relay for collab live sessions   |
| **[@oh-my-pi/pi-ai](packages/ai)**                                            | Multi-provider LLM client with streaming and model/provider integration     |
| **[@oh-my-pi/pi-catalog](packages/catalog)**                                  | Model catalog: bundled model database, provider descriptors, and identity   |
| **[@oh-my-pi/pi-agent-core](packages/agent)**                                 | Agent runtime with tool calling and state management                        |
| **[@oh-my-pi/pi-coding-agent](packages/coding-agent)**                        | Interactive coding agent CLI and SDK                                        |
| **[@oh-my-pi/pi-tui](packages/tui)**                                            | Terminal UI library: one component tree, rendered as rows or natively (TSP) |
| **[@oh-my-pi/pi-natives](packages/natives)**                                  | N-API bindings for grep, shell, image, text, syntax highlighting, and more  |
| **[@oh-my-pi/omp-stats](packages/stats)**                                     | Local observability dashboard for AI usage statistics                       |
| **[@oh-my-pi/omptype](packages/omptype)**                                     | ArkType-compatible schema validation with lazy JIT compilation              |
| **[@oh-my-pi/pi-utils](packages/utils)**                                      | Shared utilities (logging, streams, dirs/env/process helpers)               |
| **[@oh-my-pi/pi-wire](packages/wire)**                                        | Shared collab live-session protocol types and relay constants               |
| **[@oh-my-pi/pi-mnemopi](packages/mnemopi)**                                  | Local SQLite memory engine for omp agents                                   |
| **[@oh-my-pi/snapcompact](packages/snapcompact)**                             | Bitmap-frame context compression package and SQuAD eval suite               |
| **[@oh-my-pi/browser-relay](packages/browser-relay)**                         | Chrome extension that lets the Eval browser API drive your existing tabs    |
| **[@oh-my-pi/pi-metaharness](packages/metaharness)**                          | Unified benchmark runners, Harbor run storage, REST/SSE API, live dashboard |
| **[@oh-my-pi/typescript-edit-benchmark](packages/typescript-edit-benchmark)** | Edit benchmark suite built on TypeScript source mutations                   |

### Rust Crates

| Crate                                      | Description                                                                                              |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| **[omp-natives](crates/natives)**        | Core Rust native addon (N-API `cdylib`) used by `@oh-my-pi/pi-natives`; aggregates the crates below      |
| **[omp-shell](crates/shell)**            | Embedded bash 5.3 engine (parser, VM, process spawning, sessions), PTY, and process management           |
| **[omp-ast](crates/ast)**                | tree-sitter-based code summarizer and AST utilities (50+ language grammars)                              |
| **[omp-iso](crates/iso)**                | Task isolation backend resolver: APFS clones, btrfs/zfs reflinks, overlayfs, projfs, rcopy               |
| **[omp-voice](crates/voice)**            | Audio capture/playback, Opus codecs, and live WebRTC streaming primitives                                |
| **[omp-xfs](crates/xfs)**          | Parallel ignore-aware walker, directory-listing cache, glob, and content search for natives + shell      |
| **[omp-edit](crates/edit)**              | Edit engine behind the `edit` tool: line-anchored patch/hashline modes, streaming previews, atomic apply |
| **[omp-builtins](crates/builtins)**      | 67 in-process command-line utilities plus process builtins (ps, top, pgrep, pkill, …)                    |

## Contributing

适用于所有 OMP 用户的通用修复，建议同时评估是否向上游提交。fork 专有问题与发布问题请在
[LambdaExpress/oh-my-pi/issues](https://github.com/LambdaExpress/oh-my-pi/issues) 反馈。

Issues and pull requests are open to everyone. Open PRs are currently a
**trial** — the previous vouch requirement is lifted while we evaluate how it
goes, and it may return. See **[CONTRIBUTING.md](CONTRIBUTING.md)** for
guidelines on contributing.

---

## License

OMP 使用 [MIT License](LICENSE)。第三方与 vendored 代码继续遵循各自许可证；完整归属见
[THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt) 及组件目录内的许可证文件。

第三方和 vendored 代码（包括 `crates/builtins/LICENSE` 标识的部分）继续遵循原许可证。CLI、native addon 与 Robomp 分别维护自己的 `THIRD-PARTY-NOTICES.txt`；`omp --license` 显示 CLI 与 addon 的许可证。

- © 2025 Mario Zechner
- © 2025-2026 Can Bölük
- © 2026 [Stencil Labs, Inc.](https://stencil.so)

- [Fork releases](https://github.com/LambdaExpress/oh-my-pi/releases)
- [上游 OMP](https://omp.sh)
- [Stencil Labs](https://stencil.so)
- [贡献指南](CONTRIBUTING.md)
