# Chat Tidy

在 Claude Code 或 Codex 里说一句 **“帮我归档一下”**，先看旧对话清单，确认后再归档。想撤回时说 **“恢复刚才那批”**。

两个插件入口共用同一份技能和本地脚本。无需安装 npm 依赖。

## 你会看到什么

以下是虚构示例。助手把可以选择的条目统一编号，并保留每条的归档理由。

| 分类 | 编号 | 来源 | 标题 | 理由 |
| --- | --- | --- | --- | --- |
| 建议归档 | 1 | Codex | 纸船航线草稿 | 已闲置 8 天 |
| 建议归档 | 2 | Codex | 你好 | 问候标题，已闲置满 24 小时 |
| 可选 | 3 | Claude | 云朵邮票样张 | 在分组「天空邮局」里 |
| 可选 | 4 | Codex | 松果灯罩 | 闲置 2 天，未满 3 天 |

**不动 5 条**，包括当前对话、置顶和仍在运行的对话。

> “全部”只包括建议项。全部归档，还是要留下哪几条？

可以回答“按建议归档，留下 2”，也可以说“只归档 1 和 3”。执行后助手会报告成功、跳过和失败的条数。

## 安装与卸载

已在 Windows 11 上用本地目录安装验证（Codex CLI 0.180.0-alpha.5、Claude Code 2.1.355），从 GitHub 安装尚未验证。若版本不支持某个子命令，请查本机插件帮助。

**Claude Code** 在客户端内依次输入

```text
/plugin marketplace add zengziyibill-ctrl/chat-tidy
/plugin install chat-tidy@chat-tidy
```

卸载插件并移除该市场

```text
/plugin uninstall chat-tidy@chat-tidy
/plugin marketplace remove chat-tidy
```

**Codex** 在终端运行

```sh
codex plugin marketplace add zengziyibill-ctrl/chat-tidy
codex plugin add chat-tidy@chat-tidy
```

卸载插件并移除该市场

```sh
codex plugin remove chat-tidy@chat-tidy
codex plugin marketplace remove chat-tidy
```

运行脚本需要 Node.js 20 或更高版本。启动器先检查 PATH，Windows 还会按运行时目录的更新时间从新到旧检查 Codex 随附的 Node。要使用 SQLite 置顶信息，请选用带 `node:sqlite` 的 Node 版本。

## 支持范围

| 环境 | 能处理的对话 |
| --- | --- |
| Codex | 只处理本机 Codex 对话。不能管理 Claude 对话。 |
| Claude 桌面版的 Code 会话 | 有 `list_sessions`、`archive_session`、`unarchive_session` 工具时可管理 Claude Code 会话。另有本机 Codex 可执行文件时可同时整理两边。 |
| 缺少会话工具的 Claude Code 环境 | 只能通过本机 Codex 管理 Codex 对话。 |

不包含 claude.ai 和 ChatGPT 网页聊天。Codex 的 `app-server` 接口仍属实验性质，版本升级可能需要适配。macOS 和 Linux 未经真机验证。自动化测试使用假服务。另在 Windows 上用真实 Codex 测试对话验证过归档、恢复及子任务连带；客户端侧边栏刷新和 Claude 会话归档尚未实测。

## 归档边界

- **先确认。** 第一次请求只扫描并生成本地计划。标题和分组仅作数据。脚本不提供删除对话的操作。沙箱阻止访问时按客户端流程申请批准。
- **保护近期和重要对话。** Codex 当前、显式排除、置顶、活跃或 24 小时内有更新的对话不动。分组里的只列为可选。默认建议闲置满 3 天的对话，明显的测试或问候标题最早也要满 24 小时。
- **置顶信息有缺口时提示。** 脚本从全局状态文件和可用的只读 SQLite 数据库合并置顶 ID。两处均无法确认时显示“无法确认置顶状态”，保留原有保护项，其余只列可选。请手动核对后明确选择编号。若执行前才失去置顶信息，本次跳过。
- **执行前复核。** 再次分页读取 Codex 列表，跳过消失、更新时间改变、变为活跃或置顶的对话。同一计划内的成功记录即使已恢复也不会再次归档。重新归档须重新扫描。
- **留意子任务。** 归档 Codex 主对话会连带子任务。默认只列主对话，`--include-exec` 可另查后台任务。对于列表中已知的父子关系，脚本会跳过可能连带未选或未成功归档子任务的父对话。批次仅记录直接操作成功的条目。
- **Claude 的额外保护。** 当前、置顶、运行中、等待输入、未读、失败、有未合并 PR 或最近 24 小时活跃的会话不动。有分组或独立 worktree 的只列可选。**归档独立 worktree 会清理工作树，被 Git 忽略的文件可能丢失。恢复会话不能保证找回这些文件。**

## 本地记录与恢复

脚本只通过本机 Codex 的标准输入输出请求对话操作，不直接修改其数据库，不发送遥测。Claude 会话操作由宿主工具完成。展示给助手的清单受所在客户端的数据处理设置约束。

| 位置 | 内容 |
| --- | --- |
| `~/.chat-tidy/plans/<planId>.json` | 扫描时间、对话 ID、来源、截短标题、更新时间、分类、理由和可选编号 |
| `~/.chat-tidy/batches/<batchId>.json` | 批次时间、关联的计划、操作成功的 ID、标题、平台及逐条恢复状态 |

记录是本地明文，标题可能取自预览首行。请妥善保管，勿提交仓库。`CHAT_TIDY_HOME` 可覆盖记录目录。`CODEX_HOME` 可覆盖默认数据目录 `~/.codex`。查找 Codex 时依次使用 `CHAT_TIDY_CODEX`、PATH、Windows 上 Codex 随附的可执行文件。覆盖值指向 `.mjs` 时用当前 Node 启动。

每次收到归档或恢复成功回复后，脚本立刻用临时文件和改名更新批次。中断后可从已落盘的条目继续恢复。如果服务已执行，但进程在收到回复或写入记录前中断，请到客户端核对。Claude 项需要助手调用会话工具后才能记为已恢复。

## 手动使用

在 `plugins/chat-tidy/skills/chat-tidy/scripts/` 目录下，Windows 用 `.\chat-tidy.cmd`，macOS/Linux 用 `sh ./chat-tidy.sh`。下表列出启动器后面的参数，尖括号表示需替换的值。

| 参数 | 作用 |
| --- | --- |
| `scan [--days 3] [--include-exec] [--exclude id1,id2] [--json]` | 生成计划，显示中文表格或 JSON。`CODEX_THREAD_ID` 指定的当前对话也受保护。 |
| `apply --plan <planId> --suggested [--except 2,4]` | 确认后按建议归档，可排除编号。 |
| `apply --plan <planId> --items 1,3,5 [--except 3]` | 确认后按计划编号归档，可包含可选项。 |
| `record-claude --file <文件> [--batch <batchId>]` | 只登记 Claude 工具已成功归档的条目。文件是 UTF-8 JSON，例如 `[{"id":"demo-a","title":"云朵邮票"}]`。 |
| `history [--json]` | 从新到旧列出批次、时间、条数和恢复进度。 |
| `undo [--batch <batchId>] [--items 1,2]` | 默认处理最近未完全恢复的一批。按批次内从 1 开始的顺序选条目，恢复 Codex 项，列出待恢复的 Claude 项。 |
| `mark-restored --batch <batchId> --ids a,b` | 只标记已由 Claude 工具成功恢复的 ID。 |

扫描编号、两边合并展示的编号和批次内编号可能不同。手动部分恢复前请核对批次文件中的 `items` 顺序。单条请求失败时脚本会报告并继续处理其他条目，存在失败时以非零状态退出。

## 开发与测试

在仓库根目录，使用内置 `node:sqlite` 可直接加载的 Node 22（建议 22.13+）或更新版本运行

```sh
node --test tests/
```

测试将 Codex、用户目录和插件数据指向隔离的临时目录，以本地 `.mjs` 模拟 app-server 协议。无需真实账号、npm 安装或联网。CI 配置覆盖 Windows、macOS 和 Ubuntu，使用 Node 22。

## English

Chat Tidy is a shared Claude Code and Codex skill. Say “Help me archive old conversations” to review a numbered list. Confirm your selection to archive, then say “Restore the last batch” to undo it. Optional items require an explicit choice.

Codex handles local Codex threads only. Claude desktop can also manage Claude Code sessions when its session tools are available. Web chats are out of scope. Archiving a Claude worktree may lose Git-ignored files. Local records live under `~/.chat-tidy`. The Codex interface is experimental. See the install commands above.

[MIT License](LICENSE)
