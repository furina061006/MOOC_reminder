# SPOC 旧版考试卡片标题优先级修复

**日期**：2027-01-01  
**验证状态**：代码与单测已通过（`npm run validate`，219 tests）；真实浏览器待重载扩展并打开考试列表页后确认。

## 起因

互评 DWR 改为页面同源代理后，用户确认「第8章作业」已自动检测；但 SPOC 考试仍显示「手动确认」。用户提供的最新 SW Console 日志里：

```
[MOOC Reminder] PAGE_SPOC_EXAMS: 28 card(s) for NEU-1486300165 | classified: 0 | updated: 0
```

（该行在本次修复前还没有 pageUrl 字段。）

## 诊断证据

### 1. 28 张卡片、classified 0：那次刷新不在考试页

大学物理（二）考试页真实 HTML（用户此前提供）只有一个 `.u-quizHwListItem`：

```html
<div class="u-quizHwListItem eaxmListItem ... down" id="1252506344">
  <h4 class="j-name name ...">期末考试</h4>
  <div class="detail j-detail">
    <div class="u-quizHwInfoItem">…截止时间…</div>
    <div class="u-examInfoItem">
      <h4 class="j-name tname ...">慕课期末考试</h4>
      <a class="... j-examBtn ... u-btn-disabled">进入考试</a>
      <div class="j-status tstatus ...">答案已成功提交！请耐心等待成绩公布</div>
    </div>
  </div>
</div>
```

28 张卡片只可能来自内容/测验页（页面上的课程内容列表），而不是只含考试卡片的考试列表页。内容页没有考试的 `.j-status`，所以 `classified: 0`。现在 HTTP 日志会同时打印 `from <pageUrl>`，可以直接看 hash 路由。

### 2. 顺带发现的真实 bug：标题取成了外层

旧代码要求卡片内有 `.u-examInfoItem`，并在其内部取 `.j-name.tname` →「慕课期末考试」。上一轮为了兼容没有 `.u-examInfoItem` 的旧源课程卡片，改成了在整个卡片中按 `.j-name` 取标题；大学物理的卡片有两个 `.j-name`：

- 外层 `h4.j-name.name` →「期末考试」；
- 内层 `h4.j-name.tname` →「慕课期末考试」（存储条目的标题）。

于是即使状态被分类成功（`classified: 1`），也会用「期末考试」去匹配存储的「慕课期末考试」，结果为 `updated: 0`。这是下一轮打开考试页后必然会踩到的坑，已提前修复。

## 修复

- `readSpocCardTitle` 的选择器优先级改为：
  `.fBcjZ`（新版）→ `.u-examInfoItem .j-name` → `.j-name.tname` → `.tname` → 外层 `.j-name` → 标题标签/文本首段兜底。
- `PAGE_SPOC_EXAMS` 消息新增 `pageUrl`；SW 日志打印 `from <pageUrl>`，便于区分内容页和考试页。
- 文档补充日志三态排查：`pageUrl` 是否考试路由、`classified: 0` 是页面没有明确状态、`classified > 0 && updated: 0` 是标题/term 匹配问题。

## 验证

- `npm run validate`：219 tests 全部通过。
- 仍待真实浏览器确认：重载扩展 → 打开大学物理（二）的「考试」列表页 → Console 看 `PAGE_SPOC_EXAMS` 的 `from` 与 `classified / updated`。

## 已知边界

- 考试卡片状态只在页面 DOM 中存在；打开内容/测验页不会触发有效上报。后台 API 刷新也读不到 `.j-status` 或「有效提交次数」。
- 大学物理外层标题「期末考试」与内层子考试名「慕课期末考试」不同；未来若平台把两层标题合并或改名，需要按日志里的标题核对存储条目的 `title`。
