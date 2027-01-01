# 互评 DWR 改走课程页同源请求

**日期**：2027-01-01  
**验证状态**：代码与单测已通过（`npm run validate`，219 tests）；真实浏览器待重载扩展并刷新课程页后确认。

## 起因

用户在重载扩展并刷新课程页后，popup 仍显示：

- 概率论与数理统计「第8章作业」：作业 / 手动确认 / 互评中；
- 大学物理（二）「慕课期末考试」：考试 / 手动确认；
- 模拟电子技术基础「期中考试」：考试 / 手动确认。

用户提供了三张 popup 截图和 Service Worker Console 截图。

## 诊断证据

### 1. 互评：userId 已解析，失败在 DWR 请求本身

Console：

```
[MOOC Reminder] Course API data: 17 items from NEU-1002822009 (概率论与数理统计)
[MOOC Reminder] 互评状态查询：2 份待查，成功 0 份（其余保持原有提醒）
```

没有出现 `互评状态查询跳过：无法解析 userId`，说明 userId 已经拿到；但两个候选的 DWR 查询都返回空。读取本机扩展存储（未向仓库写入任何账号数据）确认条目仍为：

```
type: homework
testId: 1258592015
enableEvaluation: true
usedTryCount: 1
scorePubStatus: 1
peerReviewDone: 缺失
lastUpdated: 2027-01-01T12:32:00.453Z
```

之前用同一个 testId / userId 直接 POST DWR（不带 Cookie，仅显式 userId）返回：

```
stepEvaluated:true, stepSelfEvaluated:true, stepSubmitted:true
```

也就是说报文、userId、接口本身都正常。差异在**请求通道**：SW 直连从扩展上下文发出，部分浏览器（这次是 Quark）的 `Origin`/CORS/请求头行为与页面同源请求不同，导致两个查询都没有可用响应。旧日志（2026-12-27 Edge）只验证了 Edge SW 直连加 `Origin: https://www.icourse163.org` 可行；不能假设所有 Chromium 内核浏览器一致。

### 2. SPOC：Console 没有 PAGE_SPOC_EXAMS 日志

Console 里只有 API 抓取（`Course API data: 8 items from NEU-1486374162`、`apiExtractHomework` 等），没有新加的 `PAGE_SPOC_EXAMS: N card(s) ...` 日志。说明这次刷新没有在模拟电子的**考试列表页**上运行新版 content script；后台 API 刷新只能读 DTO，无法读取 DOM 里的「有效提交次数：1/1」。需要用户真正打开/刷新该考试列表页。

## 修复

- **内容脚本**（`src/content/main.js`）新增 `EVALUATE_DWR_FETCH`：接收 SW 传来的 DWR URL 与请求体，用页面同源 fetch 发出（浏览器自动带课程站 Origin），把 `{success, status, text}` 回给 SW；URL 白名单限制为 `MocEvaluateBean.getEvaluateStatus.dwr`。
- **SW**（`src/background/service-worker.js`）：
  - `COURSE_API_DATA` 与 `PAGE_RSC_DATA` 把发送方 tab id 传进 `enrichAndReconcile()` → `queryPeerReviewStatuses()` → `fetchEvaluateStatus()`；
  - 有发送方标签页时优先请求该页面的 `EVALUATE_DWR_FETCH`；页面代理失败或没有标签页时才回退 SW 直连；
  - 增加日志：`互评状态查询 userId 来源：内容脚本页面|SW 回退`、`互评 DWR 直连失败：HTTP …`；
  - 直连失败前不再静默吞掉，便于区分「没有 userId」和「请求通道失败」。
- 后台强制刷新（无发送方标签页）的既有 SW 直连路径不变。

## 验证

- `tests/unit/service-worker.integration.test.mjs`：新增「COURSE_API_DATA 优先通过内容脚本页面代理查询 DWR」，断言 SW 不发起直连 fetch，代理消息使用发送方 tab id 与正确 testId/userId，并完成自动标记。
- 既有测试仍覆盖 SW 直连、Cookie/HTML userId 回退、缺少 userId 不查询、完成状态保留与回退。
- `npm run validate`：219 tests 全部通过。

## 已知边界

- 无标签页的后台刷新仍依赖 SW 直连；如果该浏览器一直拒绝 SW 直连，这类刷新仍不会更新互评状态，但不会误标完成。
- 页面代理依赖发送方标签页里的内容脚本是新版；扩展重载后仍需刷新页面。旧内容脚本不会响应 `EVALUATE_DWR_FETCH`，此时会静默回退到 SW 直连并保持「手动确认」。
- SPOC 新版卡片的状态来自 DOM，必须打开/刷新考试列表页；后台 API 刷新无法检测。
