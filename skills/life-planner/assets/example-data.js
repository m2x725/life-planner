window.PLAN_DATA = {
  "format": "life-planner/1",
  "updated_at": "2026-12-16T21:30:00+08:00",
  "updated_by": "AI",
  "timezone": "Asia/Shanghai",
  "settings": {
    "sleep_hours": 8,
    "wake_time": "07:30",
    "life_hours": 3,
    "daily_max_hours": null,
    "priority": "deadline"
  },
  "tasks": [
    {
      "id": "report",
      "title": "课程报告",
      "goal": "3000 字报告，含 3 张图，按学校模板提交 PDF",
      "deadline": "2026-12-22 18:00",
      "status": "active",
      "confidence": "中",
      "basis": "阅读 5 篇文献 4h + 正文 3000 字按 500 字/小时 6h + 3 张图 3h + 检查修改 2h",
      "uncertainty": "图表数量和评分标准还没确认",
      "stages": [
        { "id": "read", "title": "读文献、列提纲", "hours": 4, "status": "done" },
        { "id": "draft", "title": "写正文初稿", "hours": 6, "status": "doing" },
        { "id": "fig", "title": "做 3 张图", "hours": 3, "status": "todo" },
        { "id": "check", "title": "检查与修改", "hours": 2, "status": "todo" }
      ],
      "progress": [
        { "id": "report-read-1", "date": "2026-12-15", "hours": 4, "stage": "read", "what": "读完 5 篇文献并列好提纲" },
        { "id": "report-draft-1", "date": "2026-12-16", "hours": 1.5, "stage": "draft", "what": "写完引言和第一节（约 750 字）" }
      ]
    },
    {
      "id": "exam",
      "title": "驾照科目一",
      "goal": "考试 90 分以上通过",
      "deadline": "2026-12-30",
      "deadline_tentative": true,
      "confidence": "低",
      "basis": "题库约 1500 题，刷题约 100 题/小时 15h + 模拟考 5 次 4h",
      "uncertainty": "考试日期没确认，刷题速度还没实测（慢的话会偏多）",
      "stages": [
        { "title": "刷完题库", "hours": 15, "status": "todo" },
        { "title": "模拟考 5 次", "hours": 4, "status": "todo" }
      ],
      "progress": []
    }
  ],
  "fixed": [
    { "title": "上课", "weekdays": [1, 3], "start": "09:00", "end": "12:00", "before_minutes": 40, "after_minutes": 40 }
  ],
  "off_days": [
    { "date": "2026-12-25", "note": "聚会" }
  ],
  "habits": [
    { "id": "run", "title": "跑步", "minutes": 30, "weekdays": [1, 3, 5] }
  ],
  "questions": [
    {
      "id": "q1",
      "text": "科目一考试是哪天几点？",
      "why": "现在按 12/30 暂定，日期一变每天的量就要重算",
      "assume": "12 月 30 日",
      "required": true,
      "task": "exam"
    },
    {
      "id": "q2",
      "text": "报告的评分标准有没有字数或图表要求？",
      "why": "决定「做图」阶段的大小",
      "assume": "3 张图",
      "required": false,
      "task": "report"
    }
  ],
  "assumptions": [
    "周末全天可用",
    "报告按 500 字/小时估算写作速度"
  ]
};
