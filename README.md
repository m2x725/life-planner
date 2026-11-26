# 综合规划器 · Life Planner

在项目对话里说「我今天完成了什么」，助手会把成果折算成工作量，更新今天的进度和各项任务预计剩余，并在本地网页展示计划。比如报告原剩 20 小时，今天完成的内容折算 3 小时，网页就记今日完成 3 小时、报告剩余 17 小时。无需计时。

## 下载试用版 v0.1.0-preview.2

项目包和独立技能包自带同一套「今天 / 填写 / 设置」网页。已有上一版项目，只更新界面时，可从新版项目包复制 `planner/public/` 到旧项目同一位置，保留 `planner/data/` 后刷新页面。

需要 Node.js 22.13 或更高版本。选择与你使用的助手对应的包。

- [Codex / Claude Code 项目包](downloads/life-planner-project.zip)：完整解压，在助手中打开「我的规划」文件夹。Codex 输入 `使用 $life-planner 帮我开始规划`，Claude Code 输入 `/life-planner 帮我开始规划`。
- [WorkBuddy 技能包](downloads/life-planner-workbuddy.zip)：在「技能 → 添加技能 → 上传技能」中选中压缩包，再选择自己的项目文件夹，说「使用 life-planner 帮我开始规划，并打开本地网页」。

## 每天怎么用

把相关资料放进项目的「资料」文件夹，或直接告诉助手目标和截止日期。第一次建好计划后，每天回到同一项目说一句「我今天完成了……」。网页显示今日目标、已折算成果、任务剩余和未来安排。计划数据保存在本地的 planner/data/。

已在 macOS 验证数据库读写、重复提交保护与浏览器显示。Windows 及 WorkBuddy、Claude Code 客户端的首次安装体验待验证。

## 可选搭配：AI Memory

规划器本身会保存任务和进度。需要让助手跨对话记住更多项目背景时，可按 [AI Memory 官方安装指南](https://github.com/akitaonrails/ai-memory#quick-start) 在自己的电脑上安装。
