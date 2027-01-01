# 新版 SPOC 考试卡的「有效提交次数」来自 getNewExamList.rpc

**日期**：2027-01-01  
**验证状态**：代码与单测已通过（`npm run validate`，228 tests）；真实浏览器待重载扩展后确认。

## 症状

重新导入 / 清空课程数据后点刷新，插件只打开一个 `#/learn/testlist` 临时页；
popup 里 SPOC 考试（包括新版「期中考试」和旧版期末考试）都回到「手动确认」。

旧版期末已由 `userSubmitStatus` API 兜底修复；新版「期中考试」的
`usedTryCount` 仍然只能从考试页 DOM 的「有效提交次数」得到，所以只刷新 API 不够。

## 平台数据源

新版考试卡是 React 组件（chunk 49318 中模块 849318）。它通过 FTL 只拿到
`courseId/termId/isSpoc/...`，真正的考试数据由组件自己请求：

```text
POST https://www.icourse163.org/web/j/courseBean.getNewExamList.rpc?csrfKey=…
body: { "termId": <termId> }
response: { code, result: [ { id, chapterId, name, deadline, usedTryCount, tryTime,
                              scorePubStatus, totalAnswerformInfoDtoList, ... } ] }
```

其中 `usedTryCount` 就是考试卡显示的「有效提交次数」；`getLastLearnedMocTermDto`
里对应节点的 `usedTryCount` 是 0。因此只读 DTO 永远发现不了新版考试的提交状态，
考试页 DOM 的「有效提交次数」才把它补上。

## 修复

- **内容脚本（BATCH_API_FETCH）**：对每个 SPOC term 在 DTO 之后顺带请求
  `courseBean.getNewExamList.rpc`，请求体 JSON `{termId}`；JSON 失败再尝试
  form-urlencoded。只有返回 `result` 数组且 `code` 为假时才视为有效。结果作为
  `newExamRawData` 随 `COURSE_API_DATA` 发给 SW。
- **共享合并函数** `mergeNewExamListIntoTermDto()`（`src/shared/icourse163-api.js`）：
  在 `result.mocTermDto` 中递归找 exam-like 节点，按 `id/examId/chapterId` 或
  `name + chapterId` 匹配，仅合并 `usedTryCount`/`tryTime`，不覆盖 DTO 的 `parts[]`。
  返回未合并时的原输入，保持行为不变。
- **SW**：`COURSE_API_DATA` 收到 `newExamRawData` 时先合并再调用
  `apiExtractHomework`；两条提取路径（共享/内联）都只消费合并后的 DTO，无需新字段。
- 旧路由与现有逻辑不受影响：考试页 DOM 的 `PAGE_SPOC_EXAMS` 仍是 API 取不到时的后备。

## 测试

- `mergeNewExamListIntoTermDto`：按 examId/chapterId/名称合并 `usedTryCount`，
  提取后 `examSubmitted: true`；非匹配 payload 原样返回。
- SW 集成：`COURSE_API_DATA` 携带 `newExamRawData` 时，`期中考试` 的
  `usedTryCount: 0` 被更新为 1 并自动完成。
- `npm run validate`：228 tests 全部通过（含此前新增的旧版 `userSubmitStatus` 测试）。
- 合并时 `usedTryCount` 只升不降（避免低值抹掉已存在的提交信号）。

## 验证步骤（真实浏览器）

1. 重载扩展；
2. 重新导入课程后点刷新（只打开 `#/learn/testlist` 即可）；
3. 等 API 完成，观察 SW Console 的 `COURSE_API_DATA` 与 `newExamList` 相关日志；
4. popup 里模拟电子「期中考试」、大学物理「慕课期末考试」、模拟电子
   「模拟电子技术基础期末考试试卷」都应自动完成。

## 已知边界

- `getNewExamList.rpc` 需要登录态与 csrfKey；端点或字段改名时会取不到，此时退回
  考试页 DOM。
- 只合并 `usedTryCount`/`tryTime`；如果平台以后把完成判定改成 `parts[]`，
  需要把 parts 也纳入合并，并重新核对“有效提交次数 vs 子卷状态”的优先级。
