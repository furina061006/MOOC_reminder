# 数据模型与设计决策

> 入口索引与工作约定在仓库根目录 [`AGENTS.md`](../../AGENTS.md)；本文件是 `.dsh/agents/` 知识库的一部分。

## 数据模型

### HomeworkItem UID
```
{courseId}_tid{termId}_ch{chapterId}_le{lessonId}_hw{homeworkId}
```
例: `BIT-268001_tid1460270441_ch3_l2_hw5`

### Storage Keys (chrome.storage.local)
- `homework_items` — HomeworkItem[]
- `courses` — Course[]
- `last_sync` — ISO timestamp
- `sync_errors` — 最近错误的环形缓冲
- `user_settings` — 用户偏好
- `scrape_status` — 通用抓取状态（不属于临时代理）
- `temporary_proxy_job` — 扩展拥有的临时代理页任务；含 tab ID、phase、deadline 和预期课程
- `dismissed_completed_uids` — 「清理已完成」的 tombstone 列表；reconcile 据此不再复活已清理的已完成作业
- `update_status` — 最近一次更新检查的结果缓存（当前/最新版本、下载链接、检查时间、错误、已提醒过的版本）；设置页只读它，不额外发请求
- `popup_ui_state` — popup UI 状态

### HomeworkItem 关键字段
```
{ uid, identityKey, courseId, termId, courseType, title, type, status,
  checkedOff, manuallyCheckedOff, autoDetectedCompleted, completionReason,
  hwPhase, deadline, score, totalScore, source, pageUrl, examId?,
  testId, enableEvaluation, usedTryCount, scorePubStatus,
  peerReviewDone, examSubmitted?, examSubmittedSource? }
```
- `testId`: `node.test.id`（与作业节点 id / `homeworkId` 不同），DWR 互评查询参数；旧条目可能没有。
- `enableEvaluation` / `usedTryCount` / `scorePubStatus`: 筛选互评待查条目所需（DWR 查询候选），两份提取器同步写入。
- `peerReviewDone`: DWR `getEvaluateStatus` 的查询结果；状态未知时字段缺失，只有明确互评+自评完成才为 `true` 并触发自动完成；reconcile 在后续查询无结果（`undefined`）时保留已确认的 `true`，明确返回 `false` 才允许回退。
- `examSubmitted`: 考试的提交状态（boolean）；状态未知时字段缺失，popup 据此在「自动检测」与「手动确认」间切换。新版普通课程只看 `parts[].submitStatus` / `usedTryCount`（顶层 `status` 不参与）；旧版/SPOC 考试可由 DTO 的可靠完成信号（内层 test 的 `userSubmitStatus === 2`、`usedTryCount` 等）或 SPOC 页面 `.j-status` / 「有效提交次数」> 0 得出；新版 SPOC 卡的 `usedTryCount` 来自 `getNewExamList.rpc`，BATCH 刷新时合并进 DTO 后才参与提取。reconcile 在后续 payload 没有 `examSubmitted` 时保留已确认的 `true`，明确 `false` 才允许回退。
- `examSubmittedSource`: 可选，标记 `examSubmitted` 的 DOM 来源。当前仅 `'spoc-dom'`；此类条目可被后续 DOM 上报更新，但不会被 DOM 覆盖 API/parts 已明确写入的 boolean。
- `courseType`: 'mooc' | 'spoc' | 'manual'；由 `apiExtractHomework` 写入（两份拷贝必须一致，见不变量 12），用于点击跳转时选择 `/learn/` 或 `/spoc/learn/`。旧条目可能没有该字段，因此 `resolveItemUrl(item, courseType)` 支持调用方显式传入课程类型兜底。
- `pageUrl`: API 条目由 `resolveCourseForExtraction()` 从 `course.pageUrl` 继承——即 SPOC 的真实路由 URL。**它一旦存在，`resolveItemUrl` 完全不看 `courseType`**（不变量 5）。
- `examId`: 仅考试条目有，平台考试 id；同一门考试可能从 term DTO 与 Flight `outline.exams` 两条路径到达，reconcile 用 `courseId + termId + examId` 识别为同一条。旧数据没有该字段时以 `homeworkId` 兜底。

### Course 结构
```
{ courseId, termId, activeTermId, courseName, schoolName, courseType, pageUrl }
```
- `courseType`: 'mooc' | 'spoc' | 'manual'（弱信号，可能被链接采集降级）
- `courseId`: `{school}-{numericId}` 格式；**一门课只有一条记录（唯一键）**，SPOC 与同名 MOOC 会碰撞，SPOC 优先（不变量 11）
- `termId`: **路由 termId**（learn URL 的 `?tid=`），来自链接采集/真实页面。**绝不能被 API 抓取用的 termId 覆盖**（不变量 10）
- `activeTermId`: SPOC 真实 termId（API id）。只由真实 SPOC 页写入，是「这门课是 SPOC」的唯一可靠证据（不变量 9）
- `pageUrl`: 真实 SPOC 路由 URL，由 `COURSE_UPDATE` 冻结；点击跳转的首选来源

---

## 关键设计决策

1. **无后端**: 纯浏览器扩展，所有数据在 chrome.storage.local
2. **API 优先**: 主要完成检测基于 API 字段 (userScore, usedTryCount, scorePubStatus)
4. **手动覆盖自动**: 用户手动勾选永远优先于自动检测
5. **SPA 感知**: URL hash 监控 + DOM MutationObserver
6. **SPOC 支持**: WAR 脚本注入 + DOM bridge 读真实 termId
7. **Reconcile 策略**: UID 匹配 → secondary dedup → 保留手动标记 → API 完成状态不回流

---
