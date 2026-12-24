# AGENTS.md — herdr-ide 定制版

这个仓库是 Herdr Desktop 的个人定制（mod + 便携包），不是 herdr 本体。

## 目录

- `herdr-app-git-mods/`：真正部署的 mod 源码与脚本，改这里
  - `src/*.js`：被 `deploy.ps1` 与 `src/common.js` 合包后部署的 mod
  - `assets/spaces-ide/main.js`：手写的 space 侧栏 mod（不合包，原样部署）
  - `mods/git-status/main.js`：被布局内嵌的状态栏 mod
  - `mods/ide-pane-header/main.js`：替换内置 `terminals-pane` 的 pane 头部，按 agent 换图标（`layout` 的 `pane.header.content.mod` 指向它）
  - `mods/usage-stats/main.js`：Token 用量/费用/速度 popup（顶栏“用量”打开）；数据由 WSL 的 `tokscale@4.27.2` 读原始日志现算，`deploy.ps1` 缺失时会自动 `npm i -g tokscale@4.27.2`；输出/总量含 reasoning，速度按各 agent 日志时间戳计算（OpenCode 从原始库取 `firstToken→completed`；Antigravity 从对话库 `steps.metadata` 取请求起止（CLI+IDE extension）；CommandCode 从 JSONL `meta.createdAt` 取用户回合起止，工具续轮无起点不计；其余用 tokscale 耗时；无耗时显示 —）
  - `bundle/`：从本机运行配置导出的快照（布局、键位、AI commit 配置），随 zip 分发
- `herdr-sidebar/`：上游 herdr 的源码与文档（AGENTS.md、docs/），只作参考，不参与部署
- `herdr-ide-portable.zip`：可搬到新电脑的便携包（仓库根，由 `export-bundle.ps1` 生成）

## 运行位置与生效条件

- 软件：`%LOCALAPPDATA%\Programs\herdr-app\herdr-app.exe`（本体，不含 mods）
- mod 实际加载自：`%USERPROFILE%\.config\herdr-app\mods\<mod>\main.js`
- **mod 只在 herdr-app 启动时读取**：改完必须部署 + 重启 herdr-app。关闭 app 不影响 herdr-core，pane 与终端会保留。 

## 改完的标准流程

```powershell
cd herdr-app-git-mods
.\deploy.ps1          # 合成 common.js、写 mod.json（含 spaces-ide）、同步 Fresh 插件
# 由 Agent 直接执行下方重启流程（不要让用户手动重启）
.\export-bundle.ps1   # 需要更新便携包时：导出现有配置并重打 zip
```

## 自动重启生效（Agent 直接执行，不要让用户手动重启）

改动常驻布局 mod（`ide-sidebar`、`spaces-ide`、`terminals-bar-git`、`ide-pane-header` 等）、layout（如 `deploy.ps1` 需在关闭 `herdr-app` 时补写 `terminal_menu`）或 Fresh 插件/配置后，**Agent 必须在部署并校验后主动完成重启**：

1. **关闭 `herdr-app` → 部署 → 重启 `herdr-app`**（关闭 `herdr-app` 不影响 `herdr-core`，Agent 终端会保留；从 WSL 调 PowerShell / `.exe` 务必带 `< /dev/null`）：
   ```bash
   powershell.exe -NoProfile -ExecutionPolicy Bypass -Command '
     Get-Process herdr-app -ErrorAction SilentlyContinue | Stop-Process -Force
     Start-Sleep -Milliseconds 600
     & "C:\Project\herdr-ide\herdr-app-git-mods\deploy.ps1"
     Start-Process -FilePath "$env:LOCALAPPDATA\Programs\herdr-app\herdr-app.exe"
     Start-Sleep -Seconds 3
   ' < /dev/null
   timeout 6 /mnt/c/Users/64813/AppData/Local/Programs/herdr-app/herdr-app.exe status < /dev/null
   ```
   确认输出 `"errors": []`。

2. **重启 Fresh daemon（改动 `assets/fresh-plugins/*.ts` 或 `~/.config/fresh/config.json` 后执行）**：
   - 未激活的 Fresh 进程常被 `coolInactiveFresh` 用 `SIGSTOP` 冻结（`Tsl`），直接 `fresh --cmd daemon kill` 会卡死；**必须先 `CONT` 再用精确进程名 `pkill -x fresh`**（不要用 `pkill -f`，否则会误杀当前 `bash -c` 命令自己）：
   ```bash
   pkill -CONT -x fresh 2>/dev/null || true
   sleep 0.1
   pkill -TERM -x fresh 2>/dev/null || true
   sleep 0.6
   pkill -KILL -x fresh 2>/dev/null || true
   timeout 3 "$HOME/.local/share/fresh-editor/fresh" --cmd daemon list
   ps -eo pid,lstart,stat,args | grep '[f]resh-editor/fresh'
   ```
   清理旧 daemon 后，点击或切入文件即可拉起加载新插件/配置的新 Fresh 实例（开启 `autoRestoreFiles` 时当前 Space 会自动重建）。

验证手段：

- `node --input-type=module --check < src/x.js`：这些文件是 ESM，必须带 `--input-type=module`
- `herdr-app status`：看 `errors` 是否为空
- `herdr-app check <mod目录>`：只加载一次并报告 mod 问题（`spaces-ide` 在 `init()` 会调 `hc`，建议加 `timeout 6 ... < /dev/null`）
- `hc ls --json` / `hc read <终端> --lines 18`：看终端状态与实际屏幕内容
- `herdr-app shot out.png`：截图当前窗口

## 换机 / 分发

- 新电脑：装 Herdr Desktop 并**启动一次** → 解开 zip → `powershell -ExecutionPolicy Bypass -File .\install-on-new-pc.ps1`（WSL 机器加 `-ConnectWsl`）。脚本会拷 assets、跑 deploy、还原 bundle 配置、逐个 check、切到 terminals-git 布局。
- 已配置的电脑更新：`git pull` → `cd herdr-app-git-mods; .\deploy.ps1` → 重启 app。
- git 方式：`git clone https://github.com/mushishixian/herdr-ide.git`，然后同上跑 install 脚本。

## 踩过的坑（改之前先读）

- **Windows 上 herdr 的 `bash` 是 WSL bash**（`OSTYPE=linux-gnu`），`sh` 也走 WSL。不要用 `bash -lc` / `sh -c` 处理 Windows 路径；要 shell 就用 PowerShell，要快就用 node。
- **列目录不要用 PowerShell**：冷启动约 1 秒。`ide-sidebar` 的 `listMany()` 用一次 `node -e readdirSync` 列全部目录（约 180ms），PowerShell 只作兜底；`node` 不在 PATH 时会退化成慢路径。
- **space 的 ahead/behind** 由 `ide.git.dirtySeq` 即时刷新：push/pull/commit/保存后 `common.js` 的 `bumpGitDirty()` 递增，`spaces-ide` 每 250ms 检查。不要退回只靠 `watchFolder` + 60 秒兜底。
- **启动首屏 loading（`startup-splash`）**：全屏 dialog modal（`width/height: 1`、`frame: "none"`，自绘背景）由 `terminals-bar-git` / `git-status` 的 `init()` 首个 timer tick 打开（必须 guard `checking()`——它只是 `herdr-app check` 标志，不是启动就绪信号；layout 未就绪时打开会失败，下个 tick 重试）。splash 自己轮询 `spaces()` + `panes()`：active space 当前 tab 已有 pane 且展示满 700ms 才关，10s 硬超时兜底，Esc/点击可跳过；60s 内开/关过靠共享时间戳（`ide.splash.openedAt/doneAt`）防 layout 切换重弹。验证时把部署副本 `MIN_MS` 拉长到 9000 可截图确认自动全屏出现（生产值 700ms 窗口太短，连拍容易错过）。
- **agent 标签/重连在 `common.js: syncAgentSessions`**（横幅已删，不要加回横幅）：活着的 agent 探测出 sessionId 后打 `ide.agent*` 标签并备份到 `agent-sessions.json`；完全重启（herdr-core 重启、pane 只剩裸 shell）后，shell pid 与标签里不一致时，聚焦该 tab 才按 `ide.agent_cmd` 重连（设置 `autoResumeAgent`，默认开）。同 machine 全部 space 的 pane 都打标签，但重连只发生在 active tab（first-focus heal），不要改成全量重连——活跃 agent 检测不可靠时会出现两个 agent 并存。若要「已有 agent 时聚焦原 pane」，先和用户确认。
- **opencode 的 sessionId 探测读 `~/.local/share/opencode/opencode.db` 的 `session_v2` 表**（opencode v2.5 起旧 `session` 表冻结在旧时间戳上、查它永远查不到，新装机可能连表都没有，代码按 `session_v2 → session` 兜底）：探测不到 = 没标签 = 完全重启后无从重连，症状是重启后 opencode 的 pane 全变回 `Terminal`，而走文件探测的 cmdc/codebuddy（`~/.commandcode/projects/*.jsonl`、`~/.codebuddy/sessions/<pid>.json`）不受影响。已丢的 session 都还在 v2 表里，手动在对应 cwd 跑 `opencode -s <id>`（或 `-c`）一次即可补上标签。
- **重开已关闭的 space 出现三列 pane**：旧 Fresh 编辑器 pane 在 core 里复活成裸 shell，死壳判断只认 `ide.editor=1` / `ide.fresh-ctx=1` 两种标签；都没打上时（Fresh 还没来得及跑 context 插件就关了 space）认不出它是旧编辑器，auto-restore 只 split 新编辑器、不关旧壳 → 编辑器 + agent + 旧壳三列。`isDeadEditorShell` 因此也认 `ide.editor_file`（编辑器终端的持久标签），但必须带 agent 标签除外（同一 pane 后来被当 agent 用过时不能误杀）。
- **agent pane 复制带换行，用 `ctrl+alt+shift+c`（解包复制）**：原生 `ctrl+shift+c` 按屏幕行复制，长段落被 TUI 硬换行处切断。agent TUI（opencode 等）自己排版换行、`terminalRows()` 的 `wrapped` 标志全是 `false`，只有 shell 的软换行才有标志。`ide-sidebar.copyUnwrapped`（`common.js: copySelectionUnwrapped`）读选区行重排：`wrapped=true` 精确拼接；TUI 硬换行按启发式拼接（行宽接近选区内最宽行、非装饰行、下一行非列表/标题/表格行开头，CJK 边界不加空格、行尾滚动条 `█` 字符不算内容）。原生复制不变，启发式可能把两行贴满宽度的代码误连，所以不替换默认键。调试转储在 `unwrap-copy-debug.json`。
- **popup 都是固定尺寸 overlay**（`mod.json` 的 `overlay.height`）。长内容要按行数算高度，并用 `div().relative().h(n)` 包 `div().absolute().inset_0().overflow_y_scroll()` 内部滚动，否则会被裁掉（AI commit 弹窗即此修法）。
- `deploy.ps1` 用 `ConvertTo-Json` 重写 `mod.json`，会重排字段顺序，属正常。
- `assets/spaces-ide`、`assets/terminals-bar-git` 是**从运行中的 mods 复制回来**的（`export-bundle.ps1` 负责），所以改完要先部署再 export 才能保持一致。
- **git 锁（`index.lock` 时有时无）**：只读 git 命令必须带 `--no-optional-locks`（`ide-sidebar` 的 `READ` 常量、`common.js` 的 `GIT_READ_FLAGS`），裸 `git diff/status` 会为刷新 index 拿可选锁，和 agent/终端的写命令相撞；AI 管道写命令对 `.lock` 错误自动重试 3 次、超时给 120s（herdr exec 默认 30s 会把 commit/add 杀在半路留死锁，含 git-lfs 的仓库尤其）。`.git/herdr-sidebar-ignored.lock` 是 Rust 插件的 flock 文件（空文件常驻属正常），不是 git 的锁，别误删 index.lock 之外的东西。

## 安全

- `herdr-app-git-mods/bundle/ai-commit.json` 含明文 `api_key` 且已入库。不要外传 zip 或该文件；如已公开需换 key 并移出版本库。
- **`~/.config/herdr-app/jenkins.json`（Windows 侧 `%USERPROFILE%\.config\herdr-app\jenkins.json`）含 Jenkins API Token，只存本机runtime 配置**：`export-bundle.ps1` 的文件清单是显式列表、没有它，不要加；也不要拷进 `bundle/` 或仓库。`ctrl+alt+j`（`ide-sidebar.jenkinsBuild`）按当前 pane cwd 在 `jobs` 里找最长前缀映射，POST `/job/.../build` 后轮询队列与构建状态并通知。注意 Jenkins 返回的队列/构建链接用的是它自己的规范域名（可能是内网 DNS 名，本机解析不到或连不上），代码会把这些链接的 origin 换回配置里的 `url` 再轮询——不要直接用返回的 URL。侧栏右上角的 `Jenkins ▾` 下拉按钮已按用户要求移除（全部 Job 列表面板 `renderJenkinsPanel`/`fetchJenkinsJobs` 代码仍在，但目前没有入口）；顶栏 `Jenkins` 按钮与 `ctrl+alt+j` 只构建当前项目，`jobs` 映射决定按目录查找。
- `bundle/` 的配置含个人设置（布局、键位、AI 接口地址/模型），分发前确认对象。
