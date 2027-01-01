# 互评 userId 解析修复 + 旧版 SPOC 考试 DOM 自动检测

**日期**：2027-01-01  
**验证状态**：代码与单测已通过（npm run validate，214 tests）；真实浏览器待重载扩展并刷新课程页后确认。

## 起因

用户发来 popup 截图与大学物理（二）SPOC 考试列表 HTML：

- 「概率论与数理统计」的「第8章作业」处于互评中，标签仍是「手动确认」，尽管 PR #17 已经实现 DWR 互评查询；同课程的「第8章测验」和新版期末试卷已显示「自动检测」。
- 「大学物理（二）」的「慕课期末考试」没有自动完成，标签「手动确认」；SPOC 页面明确显示「答案已成功提交！请耐心等待成绩公布」。

## 诊断证据

### 1. 第8章作业：候选字段齐全，失败点在 userId

只读检查本机已安装扩展的本地 chrome.storage.local（诊断后未提交任何真实账号数据）：

~~~
type: homework
hwPhase: peerreview
testId: 非空
enableEvaluation: true
usedTryCount: 1
scorePubStatus: 1
peerReviewDone: 缺失
~~~

pickPeerReviewItems() 的条件全部满足，条目不会因为筛选被漏掉。使用该页面登录用户的 webUser.id 直接请求 MocEvaluateBean.getEvaluateStatus.dwr，返回：

~~~
stepEvaluated:true
stepSelfEvaluated:true
~~~

查询参数、DWR 报文和页面登录态本身都没有问题。问题在 SW 拿不到 userId：PR #17 的 content script 只发送 API 数据，没有把当前页面已经能读到的用户 id 一并上报；SW 只能读 Cookie 或直连抓取课程页 HTML。新版学习页上这条直连通路没有稳定拿回 webUser，于是 queryPeerReviewStatuses() 在 userId 为空时直接返回，条目永远停在未知。

### 2. SPOC 考试：DTO 没有提交信号，状态只在 DOM

同一份本地数据中的「慕课期末考试」条目：

~~~
type: exam
usedTryCount: 0
score: 40
totalScore: null
scorePubStatus: 2
examSubmitted: 缺失
~~~

这里的 score: 40 是满分/总分，不是「已得 40 分」；不能据此当作已提交。旧 DTO 没有可用的提交字段。页面卡片的提交状态则非常明确：

~~~
.u-quizHwListItem
  .u-examInfoItem
    .j-name.tname  → 慕课期末考试
    .j-examBtn     → 进入考试（u-btn-disabled）
    .j-status      → 答案已成功提交！请耐心等待成绩公布
~~~

旧版 SPOC 考试列表是服务端渲染的，这条 DOM 状态是唯一明确来源。此前 content script 没有读取它。

## 修复

### 互评 userId

- **页面上下文**：xhr-hook-page.js 读取 window.webUser.id 并写入 data-mooc-userid，在 DOMContentLoaded / load 各捕获一次。
- **content script**：readPageUserId() 依次取上述 data 属性、DOM 顶栏 home.htm?userId= 链接、内联 webUser / userId JSON；随 COURSE_API_DATA、PAGE_RSC_DATA 上报，不写入 storage。
- **SW**：queryPeerReviewStatuses() 优先用内容脚本上报的 userId（只接受 4 位以上数字），否则回退 Cookie / 课程页 HTML；仍由 SW 直接 fetch DWR。
- **HTML fallback**：parseUserIdFromHtml() 在 webUser 之外新增 home.htm?…userId= 与 "userId" JSON 解析。后台刷新没有标签页时也能用。
- COURSE_API_DATA 与 PAGE_RSC_DATA 透传 userId。

### 旧版 SPOC 考试

- **纯函数**（src/shared/exam-status.js）：classifySpocExamStatus(statusText, buttonText, buttonDisabled)。明确「已成功提交/已提交/已完成/查看成绩」→ true；明确未提交/未开始 → false；只有禁用的「进入考试」不足以判定 → null。
- **content script**：只在 SPOC 页面读取旧版考试卡片，发送 PAGE_SPOC_EXAMS {courseId, termId, exams[]}；termId 使用 data-mooc-real-termid（源课程 term），不是路由 ?tid=。页面加载、批量 API 返回后、加载 3 秒后各上报一次。
- **SW**：PAGE_SPOC_EXAMS 只更新 type: 'exam' 且 courseId/title/termId 匹配的条目；写 examSubmitted + examSubmittedSource: 'spoc-dom'。API/parts 已明确写入的 examSubmitted 不被 DOM 覆盖。后续旧 DTO 没有 examSubmitted 时由 preserveExamCompletion 保留。
- **旧版考试标签**：没有 parts 的旧版/SPOC 考试，如果 DTO 有可靠完成信号（usedTryCount > 0、有总分的成绩、完成文本），最高只提升为 examSubmitted: true；不补 false，避免干扰 DOM 证据。

## 验证

- tests/unit/exam-status.test.mjs：SPOC DOM 状态分类（已提交、未提交、未知）。
- tests/unit/icourse163-api.test.mjs：旧版/SPOC 考试有 usedTryCount 时写入 examSubmitted: true；只有总分时保持未知。
- tests/unit/peer-review.test.mjs：HTML 只有 home.htm?userId= / userId JSON 时也能解析 userId。
- tests/unit/service-worker.integration.test.mjs：
  - 内容脚本上报 userId 时不抓页面、直接查 DWR；
  - Cookie 缺失时从个人中心链接解析 userId；
  - PAGE_SPOC_EXAMS 将源课程 SPOC 考试标记完成，并在后续 DTO 刷新后保持。
- npm run validate：214 tests，全部通过。

## 已知边界

- SPOC 自动检测依赖旧版考试列表的 .u-quizHwListItem .u-examInfoItem .j-status 结构；改版或新卡片结构不匹配时退回「手动确认」。
- 只有禁用的「进入考试」按钮、没有明确状态文本时不做判断，避免把未开放/已结束误判为已提交。
- 互评仍依赖平台内部 DWR 接口；接口改版时退回「手动确认」。
- 真实浏览器上还需重载扩展并刷新课程页确认界面；内容脚本在已有标签页里不会自动更新，必须刷新页面。
