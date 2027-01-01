# 作业提取与完成判定

> 入口索引与工作约定在仓库根目录 [`AGENTS.md`](../../AGENTS.md)；本文件是 `.dsh/agents/` 知识库的一部分。

## 自动检测判定逻辑

### 判断流程

```
递归遍历所有节点（chapters → lessons/homeworks/quizs/exam → test）
  ├─ hasSignal?（有 deadline 或 score）
  │    └─ n
  │    └─ y → contentType 是 2/3/6？或名字含关键词（仅 contentType 空缺时）
  │         └─ n → 跳过
  │         └─ y → 提取为作业项
  │              └─ done？
  │                   ├─ userScore > 0 → 完成（① 有成绩）
  │                   ├─ usedTryCount > 0 && (type:3 || type:6)
  │                   │    └─ inPeerReview? → y → 等待互评（DWR 查得互评+自评完成 → 完成；否则未完成）
  │                   │    └─ no → 完成（② 已提交）
  │                   └─ 含已完成/已批阅文本 → 完成（③ 文本标记）
```

### 完成判定表

| 类型 | 条件 | 判定 |
|---|---|---|
| quiz (type:2) | `userScore > 0` | 完成 |
| 旧版/SPOC 考试（无 parts 级信号） | 内层 test 的 `userSubmitStatus === 2`（客观题另要求 `userEffectStatus !== 0`），或 `usedTryCount > 0`，或 `userScore > 0` 且 `totalScore` 已知 | 完成；写 `examSubmitted: true`，标签「自动检测」 |
| 新版 SPOC 考试（期中考试等） | BATCH 刷新时从 `getNewExamList.rpc` 合并 `usedTryCount > 0`；若未取到则退回页面「有效提交次数」> 0 | 完成；API 路径不写 `spoc-dom` source，页面路径写 `spoc-dom`，标签「自动检测」 |
| 旧版/新版 SPOC 考试（API 无 `usedTryCount` 且无 `userSubmitStatus`） | 页面 `.j-status` 明确「已成功提交」等，或卡片「有效提交次数」> 0 | 完成；`examSubmitted: true`、`examSubmittedSource: 'spoc-dom'`，标签「自动检测」 |
| 旧版/SPOC 考试 | 只有总分/无明确信号（无 `userSubmitStatus`、无 `usedTryCount`），且页面也无明确状态 | 提交状态未知，保持「手动确认」 |
| 显式考试（`taskType`/`nodeType`/`examId`）且有 `parts[]` | 每个子卷 `submitStatus >= 2`（缺失时看 `usedTryCount > 0`） | 所有子卷都明确已提交才完成；缺任一信号 → 未知，保持「手动确认」 |
| homework 无互评 | `usedTryCount > 0` | 完成 |
| homework 互评中 (窗口内) | `scorePubStatus:0` + `now < evaluateEnd` | **未完成**；DWR `stepEvaluated && stepSelfEvaluated` 为真 → 完成（自动） |
| homework 互评中 (窗口过期) | `scorePubStatus:0` + `now >= evaluateEnd` | 完成 |
| homework 窗口关闭但未到期 | `scorePubStatus:1` + `now < evaluateEnd` | 未完成（降级到时间判断） |
| homework 窗口关闭且到期 | `scorePubStatus:1` + `now >= evaluateEnd` | 完成 |
| homework 成绩已公布 | `scorePubStatus:2` | 完成 |

### 互评阶段 (apiDetectPhase)

```javascript
function apiDetectPhase(node) {
  var nt = node.test || {};
  var t = String(node.type || nt.type || node.contentType || '');
  if (t !== '3') return null;                           // 仅作业有互评
  var e = node.enableEvaluation != null ? node.enableEvaluation : nt.enableEvaluation;
  var es = node.evaluateStart != null ? node.evaluateStart : nt.evaluateStart;
  if (!e || es == null) return null;
  var pub = parseInt(node.scorePubStatus != null ? node.scorePubStatus : nt.scorePubStatus, 10) || 0;
  if (pub === 2) return 'results';
  if (pub === 1) {
    // 平台标记了窗口关闭，但实际 evaluateEnd 可能未到
    var end = parseInt((node.evaluateScoreReleaseTime || nt.evaluateScoreReleaseTime) || (node.evaluateEnd || nt.evaluateEnd), 10);
    if (end && Date.now() >= end) return 'results';
    if (start && Date.now() < start) return 'submit';
    return 'peerreview';                                 // 平台提前标1但时间未到
  }
  var now = Date.now();
  var start = parseInt(es, 10);
  var end = parseInt((node.evaluateScoreReleaseTime || nt.evaluateScoreReleaseTime) || (node.evaluateEnd || nt.evaluateEnd), 10);
  if (start && now < start) return 'submit';
  if (end && now >= end) return 'results';
  return 'peerreview';                                   // 互评进行中
}
```

`node.test` 后备：部分 SPOC 课程的互评字段（`scorePubStatus`/`evaluateStart`/`evaluateEnd`）不在顶层而在 `test` 子对象中。

### 互评完成检测（DWR）

主 DTO 与 `getOpenHomeworkInfo` 确实不暴露「用户是否完成了互评」：

- `submitStatus` 只追作业提交，不追互评；
- `scorePubStatus: 1` 表示「互评窗口已关闭」，不等于「用户完成了互评」（已验证：SPOC 作业未做互评、窗口过期后 scorePubStatus 仍然是 1）。

但作业详情页自身会通过 `MocEvaluateBean.getEvaluateStatus.dwr` 查询互评状态（报文与参数见 [platform.md](platform.md)）。页面抓取（`COURSE_API_DATA`）与后台刷新（`apiRefreshCourse`）都走同一个 `enrichAndReconcile()`：提取后对候选条目（`pickPeerReviewItems`：作业、`enableEvaluation === true`、`usedTryCount > 0`、`scorePubStatus !== 2`、有 `testId`；不依赖 `hwPhase`，避免阶段标签缺失时漏查）批量查询：

- `stepEvaluated === true && stepSelfEvaluated === true` → `peerReviewDone: true`，并置 `status: 'completed'`、`checkedOff: true`、`autoDetectedCompleted: true`、`completionReason: 'auto'`（不写 `apiCompleted`，不冒充 API DTO 的完成标记）；
- 查询成功但未全部完成 → `peerReviewDone: false`（明确未完成，保持提醒，并允许从已完成回退）；
- 查询失败 / 缺少 `userId` / 无 `testId` / 解析失败 → **不写** `peerReviewDone`（未知，绝不因此抑制提醒）；
- reconcile 保护（`preservePeerReviewCompletion`，UID 主分支与次级去重分支共用）：已有 `peerReviewDone: true` 的条目在后续查询没有结果（`undefined`）时沿用完成状态；明确返回 `false` 才允许翻回未完成。

- **请求通道**：`COURSE_API_DATA`/`PAGE_RSC_DATA` 有发送方标签页时，SW 优先把 DWR 请求交给该页面的内容脚本做**同源 fetch**（`EVALUATE_DWR_FETCH`），浏览器自动带课程站 Origin；SW 直连作为无标签页或页面代理失败时的后备。2027-01-01 Quark 实测 SW 直连没有拿到可用结果（`成功 0 份`），同源代理路径是修复。
- **请求头**：SW 直接 fetch DWR 时必须显式设置 `Origin: https://www.icourse163.org`；扩展上下文默认的 `Origin: chrome-extension://…` 会被服务端以 403 拒绝（2026-12-27 真实 Edge 扩展环境验证）。
- **userId 解析顺序**：内容脚本随 `COURSE_API_DATA` 上报的当前页面 userId（`xhr-hook-page.js` 写入的 `data-mooc-userid` / 顶栏个人中心链接 / 内联 `webUser`）→ Cookie `NETEASE_WDA_UID` → SW 直连课程页 HTML 的 `webUser.id`、`home.htm?userId=` 或 `userId` JSON。新版学习页由 content script 直接上报最可靠；SW 直连拿不到时仍保持未知，不会误标完成。Console 会打印 userId 来源（不打印 id 本身）。

**限制**：DWR 是平台页面内部接口，改版可能失效；失效时只是退回原来的「手动确认」行为，不会误标完成。

### 旧版/新版 SPOC 考试状态（API + DOM）

旧版 SPOC（如大学物理（二）的「源课程内容」）的提交状态既可以从 `getLastLearnedMocTermDto` 内层 test 的 `userSubmitStatus` 读取（平台卡片就是读这个字段显示「答案已成功提交」），也可以在展开后的页面卡片上读 `.j-status`；2026-10 改版后的考试卡片（如模拟电子技术基础）则用「有效提交次数」和「查看答卷」链接。主 DTO 的考试节点可能没有 `usedTryCount`；仅凭总分 `score` 不能判定，但旧版 `userSubmitStatus` 是明确的 API 证据（见下）。

旧版源课程卡片（`.u-examInfoItem` 在折叠时不在 DOM 里，展开后由模板追加；存在时它带有与存储条目匹配的子考试名）：

```
.u-quizHwListItem.eaxmListItem
  h4.j-name.name           → 外层卡片标题「期末考试」（可能不是存储条目的标题）
  .u-examInfoItem
    h4.j-name.tname        → 子考试名「慕课期末考试」（插件存储/匹配用这个）
    a.j-examBtn            → 进入考试 / u-btn-disabled（折叠时可能没有）
    .j-status              → 「答案已成功提交！请耐心等待成绩公布」（可能没有）
```

标题优先级：新版 `.fBcjZ` → `.u-examInfoItem .j-name` → `.j-name.tname` → `.tname` → 外层 `.j-name`。大学物理（二）的真实卡片同时有外层「期末考试」和内层「慕课期末考试」，如果先取外层，状态文本虽能分类但标题匹配不到存储条目，`PAGE_SPOC_EXAMS` 会显示 `classified > 0` 而 `updated: 0`。

新版卡片（`.fIbzU` 是 CSS module 哈希类，可能随改版变化；当前页面为 `#j-new-exam-card` 下数字 id 的卡片）。**默认折叠时 DOM 里只有头部，`.hxSoQ` / 「有效提交次数」要展开后才由 React 渲染**：

```
#j-new-exam-card
  .fIbzU#1253331006
    .fBcjZ                 → 「期中考试」
    .r77A_                 → 「评分阶段」（阶段，不是提交证据）
    .hxSoQ                 → 「有效提交次数：1/1」（只在展开后存在）
```

- content script 只在 SPOC 页面读取两类卡片，发送 `PAGE_SPOC_EXAMS {courseId, termId, routeTermId, pageUrl, exams[]}`；`termId` 取 `data-mooc-real-termid`（源课程 term），`routeTermId` 取地址栏 `?tid=`（老师/新版考试所在 term），`pageUrl` 用于日志区分内容页/考试页。**两个 term 都可能存同名考试，SW 必须两个都匹配**。
- **旧版 API 兜底**：`apiExtractHomework` 的两份拷贝在 `parts[]` 无结果时调用 `resolveLegacyExamSubmission(node)`。内层 test 的 `userSubmitStatus === 2`（平台常量 `HW_STATUS_SUBMITTED`）视为已提交；若节点是外层考试、带 `objectTest` / `subjectTest`，则所有子项都满足才算；客观题（带 `objTotalScore`）沿用平台规则，`userEffectStatus === 0` 时不正向。这样**重新导入课程后不用先打开考试页**也能标出已提交；考试页 DOM 仍是补充。
- **新版 SPOC API**：新版考试卡的「有效提交次数」来自 `courseBean.getNewExamList.rpc`（只传 `termId`）。BATCH_API_FETCH 对 SPOC 的每个 term 顺带拉一次，作为 `newExamRawData` 随 `COURSE_API_DATA` 送 SW；SW 用 `mergeNewExamListIntoTermDto()` 按 id/chapterId/名称把 `usedTryCount` 合并进 DTO 后再提取。只合并 `usedTryCount`/`tryTime`，不覆盖 DTO 的 `parts[]`。这样新版「期中考试」在重新导入/没有考试页时也能自动检测；拿不到该接口时才退回 `PAGE_SPOC_EXAMS` 的「有效提交次数」。
- 两类卡片读取前都会先检查详情是否存在：新版看 `.hxSoQ` / 文本含 `有效提交次数`，旧版看 `.u-examInfoItem` / `.j-status`。缺失就**只点标题**展开（新版 `.fBcjZ`、旧版 `.j-titleBox`），等详情渲染（最多 2 秒）后读取，再点标题恢复折叠。只点标题，不点「进入考试」。读到的证据按数字卡片 id 缓存在 content script 内存中，同一页面的 3 秒重试/周期探测直接复用，不重复闪烁；没有读到证据时卡片保持展开，让下一次上报再读，避免状态还在加载时来回点击。
- 新版卡片按 `.fIbzU` 读取；若哈希类名变了，再从 `.fBcjZ` 标题向上找最近的数字 id 容器（以及「数字考试 id + 卡片文本含 `有效提交次数`」）兜底扫描。旧版卡片不在初始 DOM 里要求 `.u-examInfoItem`；它由展开后的 `jst-examObjInfoItem` / `jst-examSbjInfoItem` 模板追加。
- SW 用纯函数 `classifySpocExamStatus(statusText, buttonText, buttonDisabled, validSubmissionText)` 分类：`.j-status` 明确「已成功提交/已提交/已完成/查看成绩」或「有效提交次数」> 0 → true；明确未提交/未开始或 `有效提交次数：0` → false；只有禁用的「进入考试」等不足以判定 → null。正向证据优先于过期的负向文案。
- 只更新 `type: 'exam'` 且 courseId/title/termId 匹配（源 term 或路由 term 任一）的条目；写 `examSubmitted` + `examSubmittedSource: 'spoc-dom'`。已被 API/parts 明确写入过的 `examSubmitted` 不被 DOM 覆盖。
- 页面加载后、批量 API 返回后各上报一次，并在加载 3 秒后重试一次（等待后台刷新创建条目）。`REQUEST_COURSE_LINKS` 的存活应答先返回，SPOC DOM 上报异步补做，避免展开卡片的等待超过 SW 的 1.5 秒页面探测上限。SPA 菜单切换（如「测验与作业」→「考试」）只改 hash、不重新加载页面，content script 监听 `hashchange` 并在 800ms / 2500ms 后补报，卡住时无需 F5。DOM 明确完成后，后续旧 DTO 没有 `examSubmitted` 时由 `preserveExamCompletion` 保留。

### Popup 标签

| 条件 | 标签 |
|---|---|
| 互评窗口内、状态未知（`peerReviewDone` 非 boolean） | `手动确认`(琥珀色) + `互评中`(黄色) |
| 互评窗口内、DWR 已查得结果（`peerReviewDone` 为 boolean） | `自动检测`(绿色) + `互评中`(黄色)；`peerReviewDone === true` 时已完成并归入已完成列表 |
| 考试：`examSubmitted` 为 boolean | `自动检测`(绿色) |
| 考试：无 `examSubmitted`（parts、旧版 API、新版 SPOC API 与页面都没有明确状态） | `手动确认`(琥珀色) |
| 其他所有自动判定 | `自动检测`(绿色) |

### contentType 优先级

API 提供 `contentType` 字段作为类型标识，优先级高于名字正则：

| contentType | 含义 |
|---|---|
| 2 | quiz（测验） |
| 3 | homework（作业） |
| 6 | exam（考试） |

名字正则（`/测验|作业|考试|测试|quiz|exam|homework|test/i`）**仅当 contentType 空缺时**启用，防止"期末考试"因名字含"测试"被误提取。

### node.test 后备规则

所有信号和完成检测字段同时检查顶层和 `node.test` 子对象，`node.xxx || node.test?.xxx`——顶层优先：

| 用途 | 读 node.test？ | 原因 |
|------|:---:|------|
| hasSignal（提取门槛） | ✅ | deadline/score 可能在 test |
| apiDetectPhase（互评） | ✅ | scorePubStatus 等在 test |
| testId（DWR 查询参数） | ✅ | 互评查询用的是 node.test.id，不是节点 id |
| submitted（已提交） | ✅ | usedTryCount/type 在 test |
| classifyType（分类） | ✅ | contentType 优先，test.type 后备 |
| 名字正则提取 | ❌ 仅 contentType 空缺时 | 避免误匹配 |

**注意**：部分 SPOC 课程的数据是反过来的——**没有 `node.test`，所有字段平铺在节点顶层**（如大学物理使用 `node.type` 而非 `node.contentType`）。此时顶层优先规则自然生效，`apiDetectPhase` 也通过 `node.contentType` 后备来兼容这种结构。

详细实现见 `.dsh/logs/2026-06-28-completion-logic.md`。

## 新版学习页（2026-10）的考试

新版普通课程页（`/mooc/learn/…/exams`）的考试数据可能不在 `getLastLearnedMocTermDto` 的章节树里：章节里的
`{"name":"期末考试","nodeType":"legacy-exam","contentType":2}` 只是占位节点，**没有 deadline**；完整数据在页面
内联的 React Flight 数据 `outline.exams[]` 中（见 [platform.md](platform.md) 的「新版学习页的 Flight 数据」）。

提取器的两条补充规则（两份副本同步，不变量 12）：

| 规则 | 原因 |
|---|---|
| `taskType:'exam'` / `nodeType:'exam'|'legacy-exam'` / 有效 `examId` 视为显式考试，可绕过 contentType 门槛 | 平台已明确声明类型，不是名字猜测；`examId:'-1'` 是测验占位值，不算 |
| `parts[].deadline` 可作为 `hasSignal` 的截止时间；考试的 `parts` 子树不再递归 | 新版考试的截止时间可能只写在客观题/主观题子试卷里 |

名字正则仍只在 contentType 缺失时兜底；不要把这条改成「名字含考试就放行」。现有实现见
`isExplicitExam` / `firstPartNumber`（shared）与 `apiIsExplicitExam` / `apiFirstPartNumber`（SW 内联）。

### 新版普通课程的考试完成状态（2027-01）

新版考试条目在 `outline.exams[].parts[]` 里带有每个子卷的提交状态：

- `submitStatus`：null/1 = 未打开/草稿，2 = 已提交；**存在时优先于 `usedTryCount`**（与平台考试卡片 JS 一致）；
- `usedTryCount`：`submitStatus` 缺失时的后备（>0 = 已提交）；
- 顶层 `exam.status` **不能用于完成判定**：2027-01-01 的真实快照里顶层是 `submitted`，但客观题 `submitStatus` 为 0、`usedTryCount` 为 0，页面显示「前往作答」。只看顶层会把未提交考试误标完成、抑制提醒；
- `src/shared/exam-status.js` 的 `resolveExamSubmission(exam)` 只看 `parts[]`：所有子卷都有明确信号且全部已提交才返回 `true`；任一明确未提交返回 `false`；任一子卷缺信号返回 `null`。三态结果写入 `examSubmitted`（仅 `true`/`false` 时存在），两份提取器同步调用同一函数；
- `resolveLegacyExamSubmission(exam)` 处理旧版/SPOC：`userSubmitStatus === 2` 才返回 `true`；带 `objectTest`/`subjectTest` 时要求全部满足；客观题 `userEffectStatus === 0` 保持 `null`；其余情况返回 `null`，不写 `false`，不影响 DOM/parts 证据；
- reconcile 用 `preserveExamCompletion` 在后续旧 DTO 没有 `parts` 数据时保留 `examSubmitted: true` 与完成状态，后续明确 `false` 才允许回退；
- `main.js` 在 Flight 文本/地址变化时重新上报，因此提交后刷新页面或重新打开 popup 刷新能拿到新状态。

## 同一门考试的两个数据源（2026-12）

新版普通课程的同一门期末考试会从两条路径进入插件：

1. `getLastLearnedMocTermDto` 的 `chapters[].exam`：名称可能是完整试卷名（如「2026-2027学年秋季学期期末试卷」），
   提取出的 UID 带章节上下文（`_ch1252504312_`）；
2. 新版学习页 Flight 数据的 `outline.exams[]`：名称通常只是「期末考试」，UID 不带章节/课时上下文。

两者的平台 `examId` 相同（本例是 `1233328284`），但标题不同，原来的 UID 去重和标题二次去重都拦不住，于是 popup 显示两条同名考试。
现在：

- 提取器对考试记录平台 id（`examId` 优先，否则 `id`/`homeworkId`），同一 payload 内按平台 id 去重，并写入 `examId` 字段；
- reconcile 在 `courseId + termId + type=exam + 平台 id` 相同时视为同一门考试；若旧数据里已经存了两条，下一次同步会把它们合并（手动完成状态、最早 `firstSeen` 取并集）。

两份提取器（shared + SW 内联）保持同步，见不变量 12。回归测试在 `tests/unit/icourse163-api.test.mjs` 与
`tests/unit/service-worker.integration.test.mjs`。

## 同名条目的去重（只在同一章内生效）

提取的最后一步会合并「名字几乎相同且共前缀」的噪音项（如「期末测试题」vs「期末测试」，长度差 ≤2）。**合并只在同一个 `chapterId + lessonId` 容器内进行**，跨章节的同名条目必须保留；没有 `chapterId` 的节点不参与合并（宁可留重复，也不丢真实条目）。

2026-10-21 的真实案例：`NEU-1002123005`「高级语言程序设计」（智慧慕课，`/mooc/learn/…/assessments?tid=1488158441`）把八周的作业都命名为「本周作业」、测验都叫「本周测验」。DTO 里 16 个节点**全部带 deadline**，旧的纯名字去重把后七周整批删掉，界面只剩 3 条（每章第一次出现的那个名字）。改为按容器合并后 16 条全部提取。

两份拷贝同步：`src/shared/icourse163-api.js` 与 SW 内联的 `apiExtractHomework`（不变量 12）；`tests/unit/icourse163-api.test.mjs` 与 `tests/unit/service-worker.integration.test.mjs` 各有一条回归测试。
