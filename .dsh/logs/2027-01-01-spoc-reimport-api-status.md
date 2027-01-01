# 重新导入课程后旧版 SPOC 考试状态丢失 → 改读 DTO 的 userSubmitStatus

**日期**：2027-01-01  
**验证状态**：代码与单测已通过（`npm run validate`，224 tests）；真实浏览器待重载扩展后确认。

## 症状

用户确认 SPOC 考试页可自动检测后，清空并重新导入课程，再点刷新。插件只打开了一个
`#/learn/testlist` 临时页，popup 里考试又全部回到「手动确认」。

## 根因

临时页 `#/learn/testlist` 是正常的 API 批量刷新入口，不是用来看考试 DOM 的。
重新导入后旧的 `homework_items` 已清空，旧的 DOM 证据也随之丢失；而旧版 SPOC 考试
此前只依赖考试页展开后的 `.j-status`，所以：

- 刷新时只开测验页，读不到考试页 DOM；
- 旧版源课程考试没有 parts[]，`resolveExamSubmission()` 返回 `null`；
- 现有 legacyDone 只有 usedTryCount/总分等不充分字段，无法判定；
- 结果 `examSubmitted` 缺失 → 手动确认。

## 平台事实

旧版考试模块（`tp_learn_index_desktop_modules_learn_exam_*.js`）和页面数据：
`getLastLearnedMocTermDto` 的 `mocTermDto.chapters[].exam` 下有
`objectTest` / `subjectTest` 内层 test，其字段包括：

- `userSubmitStatus`：平台常量 `HW_STATUS_SUBMITTED = 2`（1 = draft）；
- `userEffectStatus`：`QUIZ_SUBMIT_VALID = 0`；
- 客观题/主观题各自的总分字段 `objTotalScore` / `sbjTotalScore`；
- 内层 test 的 `name` 就是 popup 里存的「慕课期末考试」/「模拟电子技术基础期末考试试卷」。

旧版卡片逻辑：

- 客观题：`userSubmitStatus === 2 && userEffectStatus !== 0` 才进入「答案已成功提交 / 成绩公布」分支；
- 主观题：`userSubmitStatus === 2`；
- 外层卡片本身不展示提交状态，状态在展开后的内层子项上。

## 修复

- `src/shared/exam-status.js` 新增 `resolveLegacyExamSubmission(exam)`：
  - 内层 test `userSubmitStatus === 2` → true；
  - 带 `objectTest` / `subjectTest` 的外层节点 → 所有子项都 true 才 true；
  - 客观题（有 `objTotalScore` / `objTotalMark`）在 `userEffectStatus === 0` 时保持 `null`，与平台不显示正向状态一致；
  - 其他情况返回 `null`，不写 `false`，不阻挡 DOM/parts 证据。
- 两份提取器同步接入（不变量 12）：`src/shared/icourse163-api.js` 与 SW 内联
  `apiExtractHomework`；顺序是 parts 的 `resolveExamSubmission()` → 旧版 API
  `resolveLegacyExamSubmission()` → legacyDone 兜底。
- 手动刷新 / 重新导入走临时页的 `BATCH_API_FETCH`；内容脚本首选的
  `getLastLearnedMocTermDto` 正是带用户提交字段的 DTO，所以即使只打开
  `#/learn/testlist` 也能恢复旧版考试状态。
- 自动测试新增：内层 `userSubmitStatus=2` 判定、客观题 `userEffectStatus=0` 不正向、
  外层 `objectTest`/`subjectTest` 全提交才判定；提取器测试覆盖既有/新增两种结构。

## 验证

- `npm run validate`：224 tests 通过。
- 真实浏览器待确认：重载扩展 → 重新导入或删除后刷新（只出现测验页即可）→ 等 API
  完成 → popup 中大学物理「慕课期末考试」与模拟电子「模拟电子技术基础期末考试试卷」
  应显示自动检测；期中考试由页面/parts 继续检测。

## 已知边界

- 如果平台在某个 term 的 DTO 中不返回 `userSubmitStatus`，仍需要打开该 SPOC 考试页读取
  `.j-status` 作为补充；接口字段改名时需同步调整 `resolveLegacyExamSubmission()`。
- 本修复只提升为 true（或保持未知），不会用 API 明确写 false；因此不会压掉页面证据。
