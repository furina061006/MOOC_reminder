# 互评完成状态自动检测（MocEvaluateBean DWR）

**日期**：2026-12-22  
**验证状态**：代码与单测已通过；2026-12-27 在真实 Edge 扩展环境复现并修复 SW 请求头 403 问题，待重载扩展后确认界面显示。

## 背景

已有 DTO（`getLastLearnedMocTermDto`）和 `getOpenHomeworkInfo` 只说明用户是否提交了作业，不说明是否完成了互评；`scorePubStatus` 的窗口状态也不等于本人完成互评。因此互评窗口内的作业原本只能标「手动确认」，即使本人已经完成互评、自评，仍会持续提醒。

moocflow 项目在真实课程页面上确认了作业详情页使用的 DWR 接口：

`POST /dwr/call/plaincall/MocEvaluateBean.getEvaluateStatus.dwr`

报文包含 `c0-param0=NUMBER:<testId>`、`c0-param1=NUMBER:<userId>` 和必需的 `batchId`，返回的回调对象含 `stepEvaluated` / `stepSelfEvaluated` 等字段。只有这两个字段都为 `true` 才代表互评与自评都已完成。

## 实现

- **共享纯函数**（`src/shared/peer-review.js`）：解析 Cookie / HTML 里的 `userId`；筛选待查互评条目；构造 DWR 请求体；解析回调；把查询结果写回条目。解析失败、异常回调、缺字段一律返回空/未知，不抑制提醒。
- **提取器**（`src/shared/icourse163-api.js` 与 SW 内联 `apiExtractHomework` 两份同步，不变量 12）：为条目补充 `testId`（来自 `node.test.id`，不是作业节点 id）、`enableEvaluation`、`usedTryCount`、`scorePubStatus`。UID 仍以 `node.id` 为准，不会重复建条目。
- **SW**（`src/background/service-worker.js`）：提取后经 `enrichAndReconcile()` 对候选条目批量查询 DWR；页面抓取（`COURSE_API_DATA`）与后台刷新（`apiRefreshCourse`）共用该入口。`userId` 优先读 `NETEASE_WDA_UID` Cookie，读不到时由 SW 直接抓取课程页 HTML 解析 `webUser.id`。DWR 也由 SW 直接 `fetch`（并发 4、复用 `withTimeout` 超时 15 秒），不依赖标签页上下文。查询结果只写 `peerReviewDone`；确认完成时设 `status: 'completed'`、`checkedOff`、`autoDetectedCompleted`、`completionReason:'auto'`，不写 `apiCompleted`（避免与 API DTO 的完成标记混淆）。reconcile 用 `preservePeerReviewCompletion()` 在后续查询无结果（`undefined`）时保留已有 `peerReviewDone:true`；DWR 明确返回 `false` 时允许回退。
- **Popup**：互评作业的 `peerReviewDone` 为布尔值时标签改为「自动检测」，状态未知时保持「手动确认」；无论是否完成都保留「互评中」标签，已完成条目按原有样式归入已完成列表。

## 为什么直接在 SW 请求

项目 `manifest.json` 已有 `https://www.icourse163.org/*` host permission 与 `cookies` 权限，SW 的 `fetch()` 已在 `apiFetchRpcTermDto` / `apiFetchDwrTermDto` 中直接请求 icourse163；moocflow 实测 `getEvaluateStatus.dwr` 按显式 `(testId, userId)` 查询，不依赖 Cookie/UA/Referer。因此不需要新增内容脚本代理消息与整页 HTML 传输，直接由 SW 发请求更简单，也让后台刷新路径与无标签页上下文都能查询。

**2026-12-27 补充**：浏览器扩展上下文发出的请求默认带 `Origin: chrome-extension://…`，icourse163 的 DWR 会以 403 拒绝（Node 直接请求不带 Origin，所以离线对比没暴露这一点）；SW 必须在请求头显式设置 `Origin: https://www.icourse163.org`（与 `apiFetchRpcTermDto`/`apiFetchDwrTermDto` 一致）。已在真实 Edge 扩展 Service Worker 中验证：不带 Origin → 403、空响应；带 Origin → 200、`stepEvaluated:true, stepSelfEvaluated:true`。

> 修订说明（同日）：初版曾走内容脚本同源 XHR 代理（`EVALUATE_DWR_FETCH` / `GET_PAGE_HTML`）、只在 `COURSE_API_DATA` 查询并复用 `apiCompleted` 做保护；复核后已移除代理链路、统一两条入口、去掉未使用的 `peerReviewStatus` 与重复的 reconcile 保护分支。

## 验证

- `tests/unit/peer-review.test.mjs`：Cookie（完整串与单条值）/ HTML userId 解析、候选筛选、DWR 请求体（含 `batchId`）、真实格式回调解析、异常与缺字段返回空、完成判定与写回逻辑。
- `tests/unit/icourse163-api.test.mjs`：提取器保留 `testId` 与互评相关字段。
- `tests/unit/service-worker.integration.test.mjs`：DWR 完成自动标记、未完成保持提醒、缺 userId 不发起查询、Cookie 缺失直接抓取页面 HTML 兜底、已有完成状态在后续失败时保留、明确未完成允许回退、次级去重分支保留完成状态。测试数据全部使用合成 id。
- 真实浏览器验证：2026-12-27 在真实 Edge 扩展 Service Worker 中复现了 DWR 403（缺 `Origin`）并验证加上 `Origin` 后返回正常完成状态；界面标签与提醒数量待重载扩展后确认。

## 已知边界

- DWR 是平台页面内部接口，改版可能失效；失效时退回「手动确认」，不会误标完成。
- 若页面 HTML 与 Cookie 都读不到 userId，或条目缺少 `testId`，不做查询，保持未知。
