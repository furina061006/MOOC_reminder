# SPOC 新版考试卡片与「有效提交次数」自动检测

**日期**：2027-01-01  
**验证状态**：代码与单测已通过（`npm run validate`，218 tests）；真实浏览器待重载扩展并刷新 SPOC 课程页后确认。

## 起因

用户在新版 SPOC 页面（模拟电子技术基础，`NEU-1486374162`）打开考试列表后，截图显示：

- 「期中考试」卡片写着「评分阶段」「有效提交次数：1/1」，并出现「查看答卷」链接；
- 插件 popup 中该考试仍是「手动确认」。

用户给出明确的判定规则：考试页 `.j-status` 出现「答案已成功提交…」，**或者**「有效提交次数」大于 0，都应视为已提交。同时附上完整页面 HTML。

## 诊断证据

### 1. 新版卡片不再有 `.j-status` / `.u-examInfoItem`

2026-10 改版后的考试卡片实际结构（哈希类名来自页面 CSS module）：

```html
<div class="fIbzU" id="1253331006">
  <div class="_3Qk6i">
    <div class="_11abr">
      <div class="fBcjZ">期中考试</div>
      <div class="SoBJH">提交截止时间：2026-11-05 21:59</div>
    </div>
    <div class="EDY7U"><span class="r77A_">评分阶段</span></div>
  </div>
  <div class="_3bx3S">
    <div class="hxSoQ"><div class="_1JB_J">有效提交次数：</div><div class="_3a4YB"><p>1/1</p></div></div>
  </div>
  <div class="_2MiT4"><button class="ant-btn"><span>进入考试</span></button></div>
</div>
```

旧代码只扫描 `.u-quizHwListItem`，并且要求卡片内有 `.u-examInfoItem`；这两个条件都匹配不到新版卡片。真实页面的旧版源课程卡片（「期末测试」）同样没有 `.u-examInfoItem`，因此旧的 `.j-status` 检测也会漏。

### 2. 存储条目使用路由 term，页面状态在另一个 term

本地 `homework_items` 中「期中考试」：

```
courseId: NEU-1486374162
termId: 1488279445（路由 ?tid=）
chapterId: 1253331006（与新卡片 id 相同）
type: exam
usedTryCount: 0
score: 56
scorePubStatus: 2
examSubmitted: 缺失
```

页面同时有：

- 路由 term：`?tid=1488279445`
- 真实/源课程 term：`data-mooc-real-termid="1488001444"`

旧 `PAGE_SPOC_EXAMS` 只上报真实 term（`termId`），SW 按 termId 严格相等过滤，反而匹配不到路由 term 下的「期中考试」。现在同时上报 `routeTermId`，SW 在两个 term 中任一匹配即可。

## 修复

- **纯函数**（`src/shared/exam-status.js`）：
  - 新增 `parseSpocValidSubmissionCount(text)`，解析「有效提交次数：1/1」中的已用次数；
  - `classifySpocExamStatus(statusText, buttonText, buttonDisabled, validSubmissionText)` 新增第 4 个参数：`.j-status` 明确已提交或有效提交次数 > 0 → `true`；明确未提交/未开始或有效提交次数为 0 → `false`；无明确证据 → `null`。正向证据优先于过期负向文案。
- **content script**（`src/content/main.js`）：
  - 旧版 `.u-quizHwListItem` 不再要求 `.u-examInfoItem`，读取 `.j-name` / `.j-status` / `.j-examBtn`；
  - 新版 `.fIbzU` 读取 `.fBcjZ` 标题、`.j-status`（若有）、按钮和「有效提交次数」；
  - 哈希类名变化时按「数字考试 id + 卡片文本含有效提交次数」兜底扫描；
  - `PAGE_SPOC_EXAMS` 同时上报 `termId`（真实 term）与 `routeTermId`（路由 term）。
- **SW**（`src/background/service-worker.js`）：`PAGE_SPOC_EXAMS` 接受两个 term 任一匹配，并透传 `validSubmissionText` 给纯函数。API/parts 已经写入的 `examSubmitted` 仍优先，DOM 不覆盖。

## 验证

- `tests/unit/exam-status.test.mjs`：有效提交次数解析（`1/1` / `0/1` / 无标签）、>0 判已提交、0 判未提交、正向状态压过负向文案。
- `tests/unit/service-worker.integration.test.mjs`：路由 term 与新卡片 `有效提交次数：1/1` 的完整上报链路。
- `npm run validate`：218 tests 全部通过。

## 互评条目的未闭环诊断

同一时刻只读检查本机 Quark 扩展的 `homework_items`（未提交任何真实账号数据）：

- 「第8章作业」仍为 `peerReviewDone` 缺失、`checkedOff: false`、`lastUpdated` 仍在 2027-01-01T11:49:13Z；
- `last_sync` 已更新到 2027-01-01T12:18:52Z，说明扩展在修复提交后刷新过，但该条目没有拿到新的页面 userId 或 DWR 结果。

因此仍需用户确认操作顺序：**重载扩展 → 刷新课程页（不是只刷新 popup）→ 再打开 popup**。若刷新后仍为「手动确认」，需要 SW Console 中的互评日志（是否出现 `无法解析 userId`、`互评状态查询：…`）以及当前 `homework_items` 中该条目的 `peerReviewDone` / `lastUpdated`。

## 已知边界

- 新版卡片依赖 CSS module 哈希类名；已加数字 id 兜底，但仍以页面实际结构为准。
- 「有效提交次数」按标签后的第一个数字读取；页面文案改版时退回「手动确认」。
- 真实浏览器确认仍需重载扩展并刷新 SPOC 页面；已有标签页不会自动获得新的 content script。
