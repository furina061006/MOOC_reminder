# 旧版 SPOC 考试卡片折叠时不渲染 .j-status

**日期**：2027-01-01  
**验证状态**：代码与单测已通过（`npm run validate`，219 tests）；真实浏览器待重载扩展后确认。

## 起因

用户在重载后确认新版考试卡片「期中考试」已自动检测（日志 `classified: 1 | updated: 1`），
但两门课的期末考试仍「手动确认」：

- 大学物理（二）「慕课期末考试」：日志 `1 card(s) ... classified: 0`；
- 模拟电子「模拟电子技术基础期末考试试卷」：日志 `2 card(s) ... classified: 1 | updated: 1`（只识别到新卡片）。

用户随后贴出页面截图：两门课的源课程期末考试卡片展开后都明确显示
「答案已成功提交！请耐心等待成绩公布」，且内层子标题分别是「慕课期末考试」和
「模拟电子技术基础期末考试试卷」。

## 根因

旧版考试卡片由服务器模板渲染，模板来源：
`https://mc.stu.126.net/pub/h/learn/index/desktop/modules/learn/exam.html`。

- `jst-examListItem` 初始只有外层标题 `.j-name` 和 `.u-quizHwInfoItem`（截止时间/成绩公布时间），
  **没有** `.u-examInfoItem` 与 `.j-status`；
- `.u-examInfoItem` / `.j-status` 由展开时追加的 `jst-examObjInfoItem` /
  `jst-examSbjInfoItem` 模板生成。

因此上一版只对 `.fIbzU` 新版卡片做了自动展开，旧卡在折叠状态读不到 `.j-status`，
被 SW 记为 `classified: 0`。这不是标题匹配问题（标题优先级修复已通过新版卡片验证），
而是旧卡详情根本没有进 DOM。

## 修复

- **详情判断**：`spocCardHasDetail()` 同时识别新版（`.hxSoQ` / 有效提交次数）与旧版
  （`.u-examInfoItem` / `.j-status`）。
- **展开目标**：`spocCardHeader()` 依次取 `.fBcjZ`、`.j-titleBox`、`.titleBox`、
  首子元素；只点标题区域，按旧版模板的 `.j-titleBox` 或新版 `.fBcjZ` 展开。
- **旧卡收集**：`collectLegacyExamCards()` 使用 `.u-quizHwListItem.eaxmListItem`、
  `.u-learn-exam-list-page .u-quizHwListItem`，以及已经包含 `.u-examInfoItem` 的旧卡，
  合并进 `collectSpocExamCards()`。`#/learn/testlist` 的作业/测验卡不参与展开。
- **等待与缓存**：展开后等待详情（最多 2 秒），再留 200ms 让旧版 JST 填文本；读到
  `.j-status` 或「有效提交次数」后按数字卡片 id 缓存并恢复折叠。若这次没读到证据，
  卡片保持展开，下一次上报直接再读，避免状态尚在加载时反复点击。
- 标题仍优先取 `.u-examInfoItem .j-name` / `.j-name.tname` 的子考试名，所以
  「期末考试」→「慕课期末考试」、「期末测试」→「模拟电子技术基础期末考试试卷」都能匹配存储条目。

## 验证

- `npm run validate`：219 tests 全部通过。
- 用户此前已验证新版卡片自动展开（期中考试）。
- 本次待确认：重载扩展并刷新考试页后，大学物理日志应变为 `classified: 1 | updated: 1`，
  模拟电子应为 `classified: 2 | updated: 2`；两门课的期末考试与期中考试都应显示「自动检测」。

## 已知边界

- 旧卡展开逻辑依赖点击 `.j-titleBox` 能触发平台的详情追加；若平台把标题点击改为 hover
  或其他事件，需要同步调整。
- 自动展开的旧卡证据缓存在 content script 内存里；响应式/跨标签更新后需刷新页面重新读取。
