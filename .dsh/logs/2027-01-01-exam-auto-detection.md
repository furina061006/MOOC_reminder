# 新版普通课程考试完成状态自动检测

## 背景

新版普通课程（`/mooc/learn/…/exams`）的考试在此之前一律在 popup 里标「手动确认」。
2027-01-01 用户提供了真实考试列表页的 HTML / Flight 数据，目标是把「提交后自动标完成」补上。

## 平台证据

真实快照里，考试对象同时出现两套看似矛盾的提交信息：

- 顶层：`status: "submitted"`
- 子卷：`parts[0] = { submitStatus: 0, usedTryCount: 0, draftAid: null, … }`
- 页面卡片：`data-legacy-part-state="not-started"`，按钮是「前往作答」

也就是说 **顶层 `status` 不能单独用来判定用户是否已提交**——按它判断会把还没做的期末考试标成已完成、直接抑制提醒。

从当前新版学习页的考试 JS chunk（`8981-47e1b742216d24d1.js`）读到平台自己的判定顺序：

1. `part.submitStatus != null` → `submitStatus >= 2` 才算已提交（null/1 = 未打开/草稿）
2. 否则 `part.usedTryCount != null` → `usedTryCount > 0` 才算已提交
3. 两者都缺时才回退顶层 `status`（`"submitted"` / `"scored"`），且还要看 `draftAid`

## 实现

- 新增纯函数 `src/shared/exam-status.js` 的 `resolveExamSubmission(exam)`：只看 `parts[]`，所有子卷都有明确信号且全部已提交才返回 `true`，任一明确未提交返回 `false`，任一子卷缺信号返回 `null`（未知）。**不使用顶层 `status` 兜底**，避免上述假阳性。
- 两份提取器（`src/shared/icourse163-api.js` 与 SW 内联 `apiExtractHomework`）同步调用该函数，把结果写入 `examSubmitted`，并覆盖旧的 `done` 判定。
- reconcile 新增 `preserveExamCompletion`：后续旧 DTO 载荷没有 `parts` 时保留已有 `examSubmitted: true` 与完成状态；只有后续明确返回 `false` 才允许回退。UID 主分支与次级去重分支都调用。
- popup：`examSubmitted` 为 boolean 的考试显示「自动检测」，否则仍显示「手动确认」。
- `src/content/main.js`：把 Flight 上报的「只报一次」改为按 URL + Flight 文本指纹去重；提交后页面重新渲染 / 手动刷新时能再次上报新的考试状态。
- 单测：新增 `tests/unit/exam-status.test.mjs`；在提取器与 SW 集成测试里加入「顶层 submitted 但子卷未提交」「仅 submitStatus 标记提交」「多子卷未全部提交」「后续旧 DTO 不带 parts 仍不回退」等回归用例。

## 验证

- `npm run validate` 通过（204 项测试）。
- 真实浏览器待验证：重载扩展 → 刷新课程考试列表页 → 未提交考试应显示「自动检测」且仍未完成；提交后再刷新应自动完成。

## 限制

- 依赖新版普通课程页面内联的 Flight 数据；旧版、SPOC 或字段缺失时仍退回「手动确认」。
- 若页面在提交后没有重新提供带最新状态的 Flight（例如未重新渲染/未刷新），插件会继续保持上一次状态。
- 后续若平台把 `parts[]` 字段改名或改成按其他字段判定，需要按 page JS 的新逻辑同步调整 `resolveExamSubmission`。
