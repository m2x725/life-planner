# 不同环境怎么做

五步流程和数据格式在哪里都一样，只有「怎么放文件、怎么检查、怎么让用户看到网页」不同。先判断你属于哪一种：

| 你能做什么 | 属于 | 例子 |
|---|---|---|
| 读写用户电脑上的文件、运行命令 | 本地 AI | Claude Code、Codex、Cursor、Gemini CLI、GitHub Copilot、Trae、CodeBuddy、WorkBuddy、Qwen Code、Kimi Code、Qoder、通义灵码、Windsurf、OpenCode |
| 能运行代码，但在云端沙箱里，文件要给用户下载 | 云端 AI | ChatGPT、Claude 网页版和桌面聊天 |
| 只能聊天 | 纯聊天 AI | 没有代码和文件功能的聊天机器人 |

下文 `<skill>` 是 SKILL.md 所在文件夹的绝对路径，`<计划文件夹>` 是 prepare 输出的路径（默认 `~/我的规划`）。

## 本地 AI

### 有 Node（`node --version` 能输出 v14 或更高）

```
node "<skill>/scripts/planner.cjs" prepare                     # 第 1 步
node "<skill>/scripts/planner.cjs" check "<计划文件夹>/data.js"  # 第 3 步，写完 data.js 后
node "<skill>/scripts/planner.cjs" open                        # 第 5 步
```

`check` 的输出和网页算的一样，回复里的数字照抄它。

### 没有 Node，有 Python 3.8+

把上面的 `node "<skill>/scripts/planner.cjs"` 换成 `python3 "<skill>/scripts/planner.py"`（Windows 上是 `py` 或 `python`）。
Python 版的 `check` 只检查格式和算剩余小时，不算每天的分配：回复里每天的数字写「约」，以网页为准。
Windows 上如果 `python` 打开了应用商店或没有输出，就当作没装 Python。

### 两样都没有

用系统自带的命令手动做 prepare 的事：

1. 建文件夹，复制网页（已有 `data.js` 先备份）。
   - macOS / Linux：
     ```
     mkdir -p ~/我的规划/备份
     cp "<skill>/assets/planner.html" ~/我的规划/规划.html
     cp ~/我的规划/data.js ~/我的规划/备份/data-$(date +%Y%m%d-%H%M%S).js   # 有 data.js 时
     ```
   - Windows PowerShell：
     ```
     New-Item -ItemType Directory -Force "$HOME\我的规划\备份" | Out-Null
     Copy-Item "<skill>\assets\planner.html" "$HOME\我的规划\规划.html" -Force
     Copy-Item "$HOME\我的规划\data.js" "$HOME\我的规划\备份\data-$(Get-Date -Format yyyyMMdd-HHmmss).js"   # 有 data.js 时
     ```
   - 如果文件夹里的 `规划.html` 是从云端 AI 下载的单文件版（文件里 `id="plan-data">` 后面不是 `null`），先把它复制进 `备份/` 再覆盖，并把里面的数据写成 `data.js`。
2. 用你的写文件工具写 `data.js`（UTF-8）。
3. 自己检查：开头是 `window.PLAN_DATA = `、结尾是 `;`，中间的 JSON 用英文双引号、没有多余逗号、没有注释。
   Windows 上可以用 PowerShell 粗查一遍 JSON：
   ```
   $t = Get-Content -Raw -Encoding UTF8 "$HOME\我的规划\data.js"
   ($t -replace '^\s*window\.PLAN_DATA\s*=\s*', '' -replace ';\s*$', '') | ConvertFrom-Json | Out-Null; 'JSON 能读'
   ```
4. 打开网页：macOS `open ~/我的规划/规划.html`；Windows `Invoke-Item "$HOME\我的规划\规划.html"`；Linux `xdg-open ~/我的规划/规划.html`。
   打不开就告诉用户双击这个文件。

### 注意

- 网页直接用浏览器打开（地址是 `file:///…`），不需要也不要启动服务器。
- 只能写当前工作目录的 AI（沙箱限制）：`prepare ./我的规划`，在当前目录建计划文件夹，并告诉用户它在哪。
- Windows 上写文件不要用 PowerShell 的 `>`、`Out-File`、`Set-Content`：Windows PowerShell 5.1 默认不是 UTF-8。用你自带的写文件工具。
- Windows 终端里中文输出是乱码时，先运行 `chcp 65001`，或在 PowerShell 里运行 `[Console]::OutputEncoding = [Text.Encoding]::UTF8`。
- 时区：prepare 会输出本机时区，写进 `timezone`。

## 云端 AI

用户的电脑你碰不到，所以把数据装进网页文件，让用户下载。

1. 用户上传了以前的 `规划.html`（或 `data.js`）就先取出数据：
   `python3 "<skill>/scripts/planner.py" extract 规划.html data.js`（有 Node 也可以用 planner.cjs）。
   没上传又像是老用户，就在第 4 步问一句「有以前下载的 规划.html 吗？发给我可以接着用」，同时先按新计划做。
2. 在沙箱里写 `data.js`，检查：`python3 "<skill>/scripts/planner.py" check data.js`（有 Node 用 planner.cjs，可加 `--tz 用户时区`）。
3. 打包：`python3 "<skill>/scripts/planner.py" bundle data.js 规划.html`，把生成的 `规划.html` 放到用户能下载的位置。
4. 第 5 节写：「下载 规划.html，双击打开。以后要更新时，把这个文件发给我。」
   旧文件可以留着也可以删，网页会显示数据更新时间较新的那份。

用户的时区你不知道时，不写 `timezone`（网页按用户电脑的时区算），或在第 4 步问。

## 纯聊天 AI

你不能写文件，也不能运行代码。

1. 用户需要有这个网页文件：skill 安装包里的 `assets/planner.html`（可以改名为 `规划.html`）。用户还没有就告诉他从安装包里找。
2. 每次都输出**完整的**数据（不是只输出改动），放在一个 ```json 代码块里，不要加 `window.PLAN_DATA =`。
3. 第 5 节写：「打开 规划.html，点『我的 AI 不能直接写文件』（已有计划时在『填写』页最下面），把上面的代码块整段粘贴进去，点导入。」
4. 告诉用户：粘贴的数据只存在这个浏览器里，换浏览器要重新粘贴。
5. 新对话里没有之前的数据：请用户在网页「填写」页点「复制全部数据」发给你，再接着更新。

## 换 AI 或开新对话

- 本地 AI：直接读计划文件夹里的 `data.js`，不需要用户做什么。
- 用户发来「这是我现在的规划数据……」：本地 AI 先和 `data.js` 比 `updated_at`，用较新的那份；云端和纯聊天 AI 就以它为现有计划。
