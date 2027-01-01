# icourse163 平台与 API

> 入口索引与工作约定在仓库根目录 [`AGENTS.md`](../../AGENTS.md)；本文件是 `.dsh/agents/` 知识库的一部分。

## icourse163.org 平台

### URL 模式
- MOOC 课程（旧路径）: `https://www.icourse163.org/learn/{school}-{courseId}?tid={termId}#/learn/content`
- MOOC 课程（2026-10 起）: `https://www.icourse163.org/mooc/learn/{school}-{courseId}/{栏目}?tid={termId}` —— 平台更新架构后普通课程页换了路径，**栏目在网址路径里**：`assessments` = 测验 / 作业，`exams` = 考试（`content` 等是课程内容页）。`/learn/{courseId}/{栏目}` 是同一套页面的镜像写法
- SPOC 课程: `https://www.icourse163.org/spoc/learn/{school}-{courseId}?tid={termId}#/learn/content`（**未随普通课程迁移**）
- Hash 路由: `#/learn/content`, `#/learn/quiz`, `#/learn/exam` 等

**三条 learn 路径必须同时出现在两处**：`manifest.json` 的 `main.js` / `xhr-hook.js` matches，以及 SW 的 `LEARN_TAB_URLS`。少一处就会出现"页面里没有插件"或"页面应答了却永远不会被选中抓取"——`tests/unit/manifest.test.mjs` 双向锁住了这个耦合。平台会在两种前缀之间跳转，所以都得覆盖。

**课程 key 永远是 `learn/` 之后的那一段**，所以 `parseCourseUrl` / `parseLearnHref` 一套解析器覆盖全部三种路径；`isSpoc` 仍然只看 `/spoc/` 前缀（不变量 9）。

### SPA 特征
- Hash-based routing，无页面重载（旧 SPA）；新路径的页面结构另有变化，本项目只依赖 URL 与 API，不依赖新版 DOM
- XHR/fetch 动态加载内容，异步渲染
- DOM 类名: `j-` (JS hooks), `m-` (modules), `u-` (utilities)

### CSRF 认证

`NTESSTUDYSI` cookie 用作 CSRF token，加到 API URL 的 `?csrfKey=` 参数。

**⚠️ 该 cookie 是 HttpOnly**，`document.cookie` 读不到。必须用：

```javascript
const cookie = await chrome.cookies.get({
  name: 'NTESSTUDYSI',
  url: 'https://www.icourse163.org/'
});
const csrf = cookie?.value || '';

// Fallback（非 HttpOnly 时还能用）
const m = document.cookie.match(/NTESSTUDYSI=([a-z0-9]+);?/i);
if (!csrf && m) csrf = m[1];
```

需要 manifest 权限: `"cookies"` + `"host_permissions": ["https://www.icourse163.org/*"]`

---

## API 端点

### 主端点: getLastLearnedMocTermDto.rpc

```
POST https://www.icourse163.org/web/j/courseBean.getLastLearnedMocTermDto.rpc?csrfKey={csrf}
Content-Type: application/json;charset=UTF-8
Body: {"termId": 1476504498}
```

返回 ~200KB JSON，结构为 `result.mocTermDto.chapters[]`，每个 chapter 含 `homeworks[]`、`quizs[]`、`exam`。

每个 homework/quiz 节点含 `test` 对象，包含分数、截止日期、互评状态等全部字段。

这是**唯一对 SPOC 可用的端点**（需要真实 termId）。

### 新版学习页的 Flight 数据（2026-10）

新版普通课程页是 Next.js 服务端渲染，考试数据不在公开 RPC 里，而是内联在 HTML：

```html
<script>self.__next_f.push([1,"14:[\"$\",\"$L21\",null,{\"outline\":{…}}"])</script>
```

解码后的 `outline` 形状：

```js
{
  termId: "1487856456",
  courseId: "1001638003",
  chapters: [ … ],   // 与新版 assessments 页面同源
  exams: [{
    id: "1233326285", name: "期末考试", taskType: "exam",
    nodeType: "legacy-exam", deadline: 1793973600000, totalScore: 100,
    parts: [{ id, name: "客观题", deadline, usedTryCount, … }]
  }]
}
```

- `exams[]` 是唯一可靠的新版考试来源；章节树里的 legacy-exam 占位节点没有 deadline。
- 页面可能预取多门课，**不能只取第一个 `outline`**；必须按 `courseId` + `termId` 匹配当前页。
- 解析器是 `src/shared/next-flight.js`（纯函数）；`main.js` 只负责把含 `self.__next_f.push` 的脚本文本转给 SW。
- 这不是公开 API，页面实现变更时可能失效；失败时只是回退到原 RPC 行为，不会报错。

#### 考试提交状态（2027-01）

同一份 `outline.exams[]` 里的 `parts[]`（客观题/主观题）带用户提交状态：

- `parts[].submitStatus`：null/1 = 未打开/草稿，2 = 已提交；
- `parts[].usedTryCount`：`submitStatus` 缺失时的后备（>0 = 已提交）。

**不能只看顶层 `exam.status`**。2027-01-01 的真实 `/exams` 页面快照中，顶层是 `status: "submitted"`，但客观题的 `submitStatus` 和 `usedTryCount` 都是 0，页面渲染「前往作答」。平台自己的考试卡片 JS（同一构建的 chunk）判定顺序也是 `part.submitStatus` → `part.usedTryCount` → 顶层 `status` 兜底，且 `submitStatus` 存在时优先于 `usedTryCount`。提取器只采用 part 级信号：全部子卷都明确已提交才算完成，任一子卷明确未提交算未完成，任一子卷缺信号保持未知（纯函数见 `src/shared/exam-status.js` 的 `resolveExamSubmission`）。

### 辅助端点: getOpenHomeworkInfo.rpc

```
POST https://www.icourse163.org/web/j/mocQuizRpcBean.getOpenHomeworkInfo.rpc?csrfKey={csrf}
Content-Type: application/json;charset=UTF-8
Body: {"tid": 1247802197, "aid": null, "isDraft": false}
```

返回单个作业的详细信息，含 `submitStatus`（作业提交状态）等补充字段。

### 互评完成状态: MocEvaluateBean.getEvaluateStatus.dwr

`getLastLearnedMocTermDto` / `getOpenHomeworkInfo` 都不返回「用户本人是否完成互评」；作业详情页用 DWR 接口查询：

```
POST https://www.icourse163.org/dwr/call/plaincall/MocEvaluateBean.getEvaluateStatus.dwr
Content-Type: text/plain; charset=UTF-8

callCount=1
windowName=
c0-scriptName=MocEvaluateBean
c0-methodName=getEvaluateStatus
c0-id=0
c0-param0=NUMBER:{testId}
c0-param1=NUMBER:{userId}
batchId=1
page=%2Flearn%2F
scriptSessionId=${scriptSessionId}
```

- `testId` 是 **`node.test.id`**，不是作业节点 id（`homeworkId` = `node.id`）；互评查询必须用 `testId`。
- `userId` 解析顺序：内容脚本随 `COURSE_API_DATA` 上报的当前页面 userId（页面 `window.webUser.id` 通过 `data-mooc-userid` 传值，或 DOM 顶栏 `home.htm?userId=` / 内联 `webUser`）→ Cookie `NETEASE_WDA_UID`（形如 `<数字>#|#<时间戳>`，取 `#|#` 之前）→ SW 直连课程页 HTML（`window.webUser`、`business-runtime-globals` 的 `webUser`、`home.htm?userId=`、`userId` JSON）。新版学习页由 content script 直接给最可靠；拿不到时保持未知。
- `batchId` 必带；缺失时服务端不返回正常回调。
- 响应是文本：`//#DWR-INSERT\n//#DWR-REPLY\ndwr.engine._remoteHandleCallback('1','0',{…});`，字段 `stepSubmitted` / `stepTrained` / `stepEvaluated` / `stepSelfEvaluated`。
- **只有 `stepEvaluated === true && stepSelfEvaluated === true` 才算互评+自评完成**；异常回调、缺字段、解析失败一律按「未知」处理，不抑制提醒。
- 该接口按显式 `(testId, userId)` 查询，不依赖 Referer/UA；但 **DWR 校验 `Origin`**：扩展上下文默认发出的 `Origin: chrome-extension://…` 会被 403 拒绝，SW 必须显式设置 `Origin: https://www.icourse163.org`（与 `apiFetchRpcTermDto`/`apiFetchDwrTermDto` 一致）。2026-12-27 已在真实 Edge 扩展环境实测：不带 Origin 返回 403，带 Origin 返回 200 及 `stepEvaluated:true, stepSelfEvaluated:true`。
- **2027-01-01 Quark 实测**：SW 直连两次互评查询均未得到可用结果（Console：`互评状态查询：2 份待查，成功 0 份`），而同一个用户 id/报文用 curl 请求返回正常。现在优先经发送 API 数据的那个标签页的内容脚本做**同源 fetch**（`EVALUATE_DWR_FETCH`；浏览器自动带课程站 Origin，不手动设置），SW 直连保留为无标签页/代理失败时的后备。Console 会打印 `互评状态查询 userId 来源：内容脚本页面|SW 回退`，直连失败时打印 HTTP 状态；内容脚本同源回包中的原始 DWR 文本仍由 SW 的 `parseEvaluateStatusResponse()` 解析。
- 无标签页（后台刷新且没有可代理页面）时仍由 SW 直连并抓取课程页 HTML 解析 userId；`host_permissions` 已含 icourse163，并发上限 4、超时 15 秒。

### SPOC 考试状态: `userSubmitStatus`、页面 `.j-status` 与「有效提交次数」

旧版 SPOC（大学物理（二）等）的「源课程内容」考试列表是服务端渲染的；2026-10 改版后的考试卡片（模拟电子技术基础等）改成「有效提交次数」行：

```
旧版（.u-examInfoItem 折叠时不在 DOM，展开后由模板追加）:
.u-quizHwListItem.eaxmListItem
  h4.j-name           → 子考试名（如「慕课期末考试」「期末测试」）
  .j-examBtn          → 进入考试（提交后带 u-btn-disabled；折叠时可能没有）
  .j-status           → 答案已成功提交！请耐心等待成绩公布

新版（#j-new-exam-card 下的数字 id 卡片；.fIbzU 是哈希类）:
.fIbzU#1253331006
  .fBcjZ              → 「期中考试」
  .r77A_              → 「评分阶段」（不是提交证据）
  .hxSoQ              → 「有效提交次数：1/1」（只在展开后存在）
```

两类卡片默认折叠时详情都只在展开后出现：
- 新版（React）：`.hxSoQ` / 有效提交次数；
- 旧版源课程考试：`.u-examInfoItem` / `.j-status` 由 `jst-examObjInfoItem` /
  `jst-examSbjInfoItem` 模板在展开时追加（`jst-examListItem` 初始只有外层标题与
  `.u-quizHwInfoItem`）。content script 会先点标题（新版 `.fBcjZ`、旧版
  `.j-titleBox`；只点标题、不点「进入考试」）、等详情出现（最多 2 秒）再读取，
  读到证据后恢复折叠，并按数字卡片 id 缓存。旧版大学物理卡片有外层
  `h4.j-name`「期末考试」和内层 `.u-examInfoItem h4.j-name.tname`「慕课期末考试」，
  模拟电子对应「期末测试」→「模拟电子技术基础期末考试试卷」，代码取内层子考试名。

新版 SPOC 考试卡（期中考试等）的数据不是来自 `getLastLearnedMocTermDto`：NewExamCard 组件调用
`web/j/courseBean.getNewExamList.rpc?csrfKey=…`，请求体 `{termId}`，响应 `{code,result:[…]}`；每条带
`id`（考试 id）、`chapterId`、`name`、`deadline`、`usedTryCount`、`tryTime`、`scorePubStatus`。2027-01-01 起
BATCH_API_FETCH 对 SPOC 每个 term 顺带拉这个接口；SW 把它合并进 DTO 后按 `usedTryCount > 0` 判定。
接口不可用时才退回考试页 DOM 的「有效提交次数」。

旧版源课程考试的内层 test 在 `getLastLearnedMocTermDto` 中带 `userSubmitStatus`（平台常量 `HW_STATUS_SUBMITTED = 2`）与 `userEffectStatus`；旧版卡片正是读这些字段显示「答案已成功提交」。外层考试的子项是 `objectTest` / `subjectTest`。客观题（有 `objTotalScore`）在 `userEffectStatus === QUIZ_SUBMIT_VALID (0)` 时平台不会显示正向提交状态；主观题只看 `userSubmitStatus`。插件现在由 `resolveLegacyExamSubmission()` 读取这些字段，所以**重新导入课程后即使还没打开考试页，也能从 API 自动判定**；考试页的 `.j-status` 仍作补充。

主 DTO 的该考试节点可能 `usedTryCount: 0`、`totalScore: null`，仅凭总分（`score: 40` 或 `score: 56`）不能当作已提交；但旧版 `userSubmitStatus === 2` 是明确的 API 证据。页面上的 `.j-status` 或「有效提交次数」> 0 是 DOM 侧最明确的来源，由 SW 的 `classifySpocExamStatus()` 分类并写入 `examSubmitted`（`examSubmittedSource: 'spoc-dom'`）；`有效提交次数：0` 明确判未提交。DOM 状态不覆盖 API/parts（含旧版 API）已经给出的明确 `examSubmitted`。SPOC 页面同时有路由 term 与源课程真实 term，两个 term 下可能有同名考试，`PAGE_SPOC_EXAMS` 会同时上报 `termId` 与 `routeTermId`。

### 端点可用性矩阵

| 端点 | MOOC | SPOC |
|---|---|---|
| `getLastLearnedMocTermDto.rpc` | ✅ | ✅ (仅真实 termId) |
| `getMocTermDto.rpc` (+gatewayType=3) | ✅ | ❌ code:-1007 |
| `getMocTermDto.rpc` DWR | ❌ | ❌ |
| `getSpocTermDto.rpc` | — | ❌ code:-1004 |
| `getOpenHomeworkInfo.rpc` | ✅ | ❌ code:-1007 |
| `getNewExamList.rpc` | 新版考试卡使用；插件当前按 SPOC 接入 | ✅（SPOC 新版考试卡，2027-01-01 接入） |
| `MocEvaluateBean.getEvaluateStatus.dwr` | ✅（页面同源优先；SW 直连后备） | ✅（页面同源优先；SW 直连后备） |

---

## API 字段参考

### NODE 层 (getLastLearnedMocTermDto — chapter.homeworks[n])

```
id, gmtCreate, gmtModified, name, position, termId, chapterId,
contentType, contentId, isTestChecked, units, releaseTime,
viewStatus, testDraftStatus, test, isModify, visible
```

- `contentType`: 2=quiz, 3=homework, 6=exam
- `contentId`: 用作 `getOpenHomeworkInfo` 的 `tid` 参数
- `test`: 包含所有状态字段，见 TEST 层

### TEST 层 (node.test)

```
id, releaseTime, type, name, deadline, testTime, trytime,
usedTryCount, evaluateJudgeType, evaluateNeedTrain,
evaluateStart, evaluateEnd, evaluateScoreReleaseTime,
scorePubStatus, enableEvaluation, userScore, totalScore,
bonusScore, examId
```

- `type`: 2=quiz, 3=homework, 6=exam
- `usedTryCount`: >0 = 已提交
- `scorePubStatus`: 0=互评中, 1=窗口关闭, 2=已公布
- `evaluateStart/End`: 互评时间窗口 (ms)
- `evaluateScoreReleaseTime`: 成绩公布时间
- `enableEvaluation`: 是否启用互评
- `evaluateJudgeType`: 1=学生互评, 其他=教师评阅

### getOpenHomeworkInfo.result 层

```
tid, aid, deadline, evaluateStart, evaluateEnd, evaluateJudgeType,
evaluateScoreReleaseTime, name, description, releaseTime,
submitStatus, evaluateNeedTrain, scorePubStatus, duration,
startTime, questionCount, totalScore, allowSwitchPageCount,
switchPageCount
```

- `submitStatus`: null=未打开, 1=草稿, 2=已提交 — **只追作业提交，不追互评完成**
- `aid`: attempt/answer ID
- `startTime`: 用户开始作答时间

### SPOC 旧版源课程考试 test 层（chapter.exam.objectTest / subjectTest）

```
name, contentType, deadline, examId, userSubmitStatus, userEffectStatus,
objTotalScore, sbjTotalScore, usedTryCount, scorePubStatus, ...
```

- `userSubmitStatus`: 1=草稿, 2=已提交（平台常量 `HW_STATUS_SUBMITTED = 2`）
- `userEffectStatus`: 0=`QUIZ_SUBMIT_VALID`；客观题（有 `objTotalScore`）只有 `userSubmitStatus === 2 && userEffectStatus !== 0` 才显示已提交分支
- 主观题只看 `userSubmitStatus`；外层考试节点的 `objectTest` / `subjectTest` 子项必须全部满足
- 旧版源课程 DTO 的 `usedTryCount` 常为 0，`score` 是总分，都不是可靠完成信号

### 新版 SPOC 考试卡（getNewExamList.rpc result[]）

```
id, chapterId, name, deadline, usedTryCount, tryTime,
scorePubStatus, totalAnswerformInfoDtoList, examType, ...
```

- 请求体只有 `{termId}`；响应的 `result[]` 是考试卡数据
- `usedTryCount` 即页面「有效提交次数」，> 0 视为已提交
- 该字段不在 `getLastLearnedMocTermDto` 的考试节点里；插件在 BATCH 时合并
- 节点身份通过 `id` / `chapterId` / `name` 与 term DTO 的考试条目匹配

---
