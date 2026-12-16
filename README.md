# 生活规划 · life-planner

一个给 AI 用的 skill。对 AI 说「我有个任务要完成：……」，它每次都固定走五步：

1. **分析**：要交付什么、截止时间、已经做了多少、还缺什么信息
2. **预估时间**：拆成阶段，按「数量 × 速度」估出要多少小时，给出范围和把握
3. **排计划**：每天做多少、每个阶段哪天完成、哪里有风险
4. **向你提问**：最多 5 个问题，每个都写明为什么问、没回答前先怎么算
5. **生成本地网页**：双击就能打开的「今天 / 计划 / 填写」三页网页

网页是一个固定的 HTML 文件，不需要安装软件、不需要启动服务器，也不联网。AI 只负责写数据，
每天怎么分配由网页按固定规则算，所以换一个 AI、换一台电脑，同样的数据得到同样的计划。

之后每天说一句「今天完成了……」，AI 会把成果折算成工作量，网页跟着更新（开着的网页几秒内自动刷新）。

## 安装

### 方法一：一条命令（支持 Claude Code、Codex、Cursor、Gemini CLI、GitHub Copilot、Trae、Qwen Code、CodeBuddy、Qoder、通义灵码等 40 多种）

需要 Node.js 22.20 或更高版本。

```bash
npx skills add m2x725/life-planner
```

它会问你装给哪些 AI。加 `-g` 装到所有项目都能用；加 `-a claude-code`（或 `codex`、`cursor`、`trae` 等）只装给某一个。

### 方法二：手动放文件夹

下载 [life-planner-skill.zip](downloads/life-planner-skill.zip)，解压得到 `life-planner` 文件夹，放到你的 AI 读取 skill 的位置：

| AI | 所有项目可用 | 只在某个项目里用 |
|---|---|---|
| Claude Code | `~/.claude/skills/` | `.claude/skills/` |
| Codex、Kimi Code CLI、Cline | `~/.agents/skills/` | `.agents/skills/` |
| Cursor | `~/.cursor/skills/` | `.agents/skills/` |
| Gemini CLI | `~/.gemini/skills/` | `.agents/skills/` |
| GitHub Copilot | `~/.copilot/skills/` | `.agents/skills/` |
| OpenCode | `~/.config/opencode/skills/` | `.agents/skills/` |
| Windsurf | `~/.codeium/windsurf/skills/` | `.windsurf/skills/` |
| Trae / Trae CN | `~/.trae/skills/` / `~/.trae-cn/skills/` | `.trae/skills/` |
| Qwen Code | `~/.qwen/skills/` | `.qwen/skills/` |
| CodeBuddy | `~/.codebuddy/skills/` | `.codebuddy/skills/` |
| Qoder | `~/.qoder/skills/` | `.qoder/skills/` |
| 通义灵码 | `~/.lingma/skills/` | `.lingma/skills/` |

（路径来自 skills 安装工具的说明，以各 AI 自己的文档为准。Windows 上 `~` 是 `C:\Users\你的用户名`。）

### 方法三：ChatGPT、Claude 网页版

在设置里的 Skills（技能）处上传 [life-planner-skill.zip](downloads/life-planner-skill.zip)。
这类 AI 碰不到你的电脑，会给你一个装好计划的 `规划.html` 下载，双击打开。以后要更新时把这个文件发回给它。

### 没有 skill 功能的 AI

1. 下载空白网页 [planner.html](downloads/planner.html)，双击打开。
2. 把 [SKILL.md](skills/life-planner/SKILL.md) 的内容作为第一条消息发给 AI（能设置「自定义指令」的就放那里），再说你的任务。
3. AI 会给出一段 json 代码块。在网页上点「我的 AI 不能直接写文件」，粘贴进去，点导入。

## 怎么用

- 「我有个任务要完成：下周五前交一份 10 页的英文演讲幻灯片和讲稿」
- 「今天完成了提纲，幻灯片做了 2 页」
- 「这周六有事，不做」「截止改到 1 月 5 日」
- 网页「填写」页里回答 AI 的问题，点「复制回答，发给 AI」

计划默认保存在主目录的 `我的规划` 文件夹（Windows：`C:\Users\你的用户名\我的规划`）：

```
我的规划/
├── 规划.html   网页，双击打开
├── data.js     计划数据，AI 来写
└── 备份/       每次改之前自动备份
```

不需要账号，不上传任何东西。换一个 AI 时，本地 AI 会直接读这个文件夹；网页「填写」页的「复制全部数据」可以把计划交给任何 AI。

## 验证情况

- 已在 macOS 上用 Claude Code 按 SKILL.md 从新建计划走到汇报进度；网页在 Chrome 里以本地文件、单文件、粘贴导入三种方式打开都正常，含手机宽度和深色模式。
- 自动测试 25 项（计算核心、两个辅助脚本、打包和取回）：`npm test`。
- 还没实测：Windows 和 Linux 上的实际使用、Safari 和 Firefox、Claude Code 以外的 AI 按这套流程执行的效果、ChatGPT 和 Claude 网页版的上传。欢迎反馈。

从 0.1 版升级：0.1 版需要 Node.js 22.13 和本地服务器，数据在 `planner/data/` 的数据库里。0.2 版改成了免安装网页，旧数据不会自动搬过来；需要的话让 AI 按旧数据里的任务重新建一份计划。

## 开发

```
web/                      网页源文件（algo.js 排程算法、core-data.js 数据格式、app.js 界面、style.css）
skills/life-planner/      skill 本体（安装包里就是这个文件夹）
  SKILL.md                固定五步流程
  references/             估算方法、数据格式、各环境做法
  scripts/planner.cjs     检查 / 准备文件夹 / 打包（Node 14+）
  scripts/planner.py      同样的命令（Python 3.8+）
  assets/planner.html     由 web/ 合成的网页（不要手改）
tools/build.cjs           npm run build：合成网页
tools/package.py          npm run package：生成 downloads/ 里的安装包
test/                     npm test
```

改了 `web/` 之后运行 `npm run build`，再 `npm test`；发布前运行 `npm run package`。
