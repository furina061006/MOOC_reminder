# 同一门考试显示两条：term DTO 的 chapter.exam 与 Flight outline.exams 各建一行

**日期**：2026-12-30  
**课程**：`NEU-1002822009`「概率论与数理统计」  
**验证状态**：✅ **真机确认**（2026-12-30，用户反馈 bug 已修复）：重新加载扩展并刷新课程页后，重复的两条考试合并为一条。代码与单测另有提取器单测 + 两条 SW 集成测试覆盖。

## 现象

popup 里同一门课出现两条截止时间相同的考试：

- `2026-2027学年秋季学期期末试卷`
- `期末考试`

但平台 `/mooc/learn/NEU-1002822009/exams?tid=1488060444` 只有一张考试卡片（`examId=1233328284`，截止 2027-01-07 23:30）。

## 根因

同一门考试从两条路径进入插件：

1. `getLastLearnedMocTermDto` 的 `chapters[].exam`：章节节点是 `nodeType:'legacy-exam'` 的伪章节；
   其内部 `exam` 对象名称是完整试卷名，提取出的 UID 带 `_ch1252504312_` 章节上下文；
2. 新版学习页 Flight 的 `outline.exams[]`：名称只是「期末考试」，UID 无章节上下文。

两条路径的平台 `examId` 相同，但标题不同、UID 不同。原来的 UID 去重与「同名 + 同 deadline」二次去重都拦不住。
离线复现：两个 payload 分别提取后得到两个不同 UID 的考试项；把它们按原 reconcile 合并，会留下两条。

## 修复

- 共享提取器与 SW 内联副本（不变量 12）：
  - 读取考试的平台 id（`examId` 优先，否则 `id` / 旧字段）；
  - 同一 payload 内按平台 id 去重（避免 chapter.exam 与 exams[] 同时出现时直接建两行）；
  - 考试项写入 `examId` 字段。
- reconcile：
  - 新增 `examIdentityOf`：`courseId + termId + type=exam + 平台 id`，旧数据没有 `examId` 时用 `homeworkId` 兜底；
  - 命中相同平台 id 时合并，并在同一次 reconcile 中清掉已经存在的重复行；合并时保留任一行的手动完成状态与最早 `firstSeen`；
  - UID 完全相同的旧路径也执行折叠，否则第二条永远不会消失。

## 验证

- `tests/unit/icourse163-api.test.mjs`：同一 payload 同时带 `chapter.exam` 与 `exams[]` 时只提取一项。
- `tests/unit/service-worker.integration.test.mjs`：
  - 先 `COURSE_API_DATA` 后 `PAGE_RSC_DATA`，最终只有一条考试；
  - 预置两条旧重复行后同步，自动收成一条，并保留手动完成与最早 `firstSeen`。
- `npm run validate` 全绿（173 条测试）。

## 已知边界

- 根因定位时没有抓取真实 term DTO 响应；按用户截图标题与页面 Flight 数据形状离线构造了回归用例，修复后由用户真机确认生效。
- 只处理有真实数字平台 id 的考试；老 DOM 抓取时代留下的、`homeworkId` 不是考试 id 的考试条目不会被本次规则合并。
