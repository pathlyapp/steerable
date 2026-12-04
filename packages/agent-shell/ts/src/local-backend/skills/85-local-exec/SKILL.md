---
name: local-exec
description: Local shell / filesystem control via local_exec_shell / local_read_file / local_edit_file / local_write_file / grep / glob. Loaded only when the host actually exposes these tools.
priority: 700
tags: [local, shell, filesystem]
conditions: [tool:local_exec_shell, tool:local_read_file, tool:local_write_file, tool:local_edit_file]
match: any
---

# 本地终端 / 文件控制

| 用户意图 | 首选工具 |
| --- | --- |
| 局部修改已有文件 | `local_edit_file`（首选，避免整文件覆写） |
| 新建文件或整文件覆盖 | `local_write_file`（`path` + `content`） |
| 查看文件 | `local_read_file`（`path` 为绝对路径） |
| 按关键词/正则搜索文件内容 | `grep`（首选，避免高噪 shell 管道） |
| 按文件名模式查找文件 | `glob`（首选） |
| 执行命令 / 跑脚本 | `local_exec_shell`（`command` 为完整命令） |
| 写代码片段解决问题（Python/Node，可自动装依赖） | `local_run_snippet`（`language` + `code`，可选 `pipPackages` / `npmPackages`） |
| 打开文件 / URL | `local_open_path` |
| 调用已注册脚本 | `local_list_scripts` → `local_run_script` |
| 声明本轮交付给用户的最终文件 | `present_files`（`files: [{ path, description? }]`，最多 4 个） |

## 规则

- 改文件、装包、删数据等 destructive 操作，先简述将做什么再直接发 `tool_call`，不要停手等重复确认。
- `local_exec_shell` 返回 `stdout` / `stderr` / `exitCode`：非 0 退出码视为失败并摘要 `stderr`；路径不存在或无权限时引用原错，不要反复重试同一路径；输出为空时直接说明为空。
- **清理/删除避免习惯性 `-f`**：工作区或用户目录删单个文件/目录优先 `[ -e path ] && rm path`（或 `rm -r path`），仅 `/tmp` 等系统临时目录的具体临时文件可直接 `rm -f`。
- **交付文件要声明**：最终产出写好后调用 `present_files` 标 `purpose: "output"`（预览/中间文件分别标 `"preview"` / `"intermediate"`，不生成交付卡片），并在最终回复用行内代码给出完整路径。
- **超时 ≠ 失败，严禁重跑 GUI 启动命令**：返回 `timedOut: true` 且为 GUI/常驻程序时先确认进程是否仍在运行，勿重复启动；带 `gui` 字样的启动命令返回 `success: true` + `stillRunning: true` 即表示界面已拉起，直接告知用户操作。
- **交互命令续同一会话**：需读提示再输入时给 `local_exec_shell` 传 `yieldMs`；返回 `stillRunning: true` 与 `sessionId` 后，下一步用 `write_stdin` 带回 `sessionId`（只看新输出时 `chars` 传空串），不要开新命令重跑。

<!-- @if os:win32 -->
## Windows 命令规范（按真实 shell 选方言）

Windows 下 `local_exec_shell` 默认 **PowerShell**，也可能为 `cmd`。首条命令返回带 `shell` 字段（`powershell` / `cmd` / `wsl` / `bash` / `zsh`），后续命令按该方言编写；路径含空格加双引号；切目录优先用 `local_exec_shell.cwd`。

### PowerShell（默认）常用命令

| 目的 | 命令 |
| --- | --- |
| 当前位置 / 列目录 | `Get-Location` / `Get-ChildItem`（含隐藏 `-Force`） |
| 读文本 / 搜索内容 | `Get-Content "C:\f.txt" -Raw`（`-TotalCount 50`）/ `rg` 或 `Select-String` |
| 查找文件 / 建目录 | `Get-ChildItem "C:\dir" -Recurse -Filter "*.ts"` / `New-Item -ItemType Directory -Force "C:\d"` |
| 复制 / 移动 / 删除 | `Copy-Item` / `Move-Item` / `Remove-Item` |
| 环境变量 / 查命令 | `$env:PATH` / `$env:K="v"; cmd` / `Get-Command pnpm` |
| 运行带空格 exe / 查进程 | `& "C:\Program Files\App\tool.exe" --help` / `Get-Process` |

### cmd.exe 等价命令（`shell` 为 `cmd` 时）

列目录 `dir`、读文件 `type "C:\f.txt"`、搜内容 `findstr /s "词" "C:\dir\*"`、环境变量 `echo %PATH%`、文件操作 `copy` / `move` / `del`。

- `shell` 为 `cmd` 时勿发 PowerShell cmdlet；PowerShell 5.1 中 `;` 不检查退出码，需 `命令A; if ($LASTEXITCODE -eq 0) { 命令B }`；运行当前目录脚本用 `.\script.ps1` 或 `.\tool.exe`。
<!-- @endif -->
