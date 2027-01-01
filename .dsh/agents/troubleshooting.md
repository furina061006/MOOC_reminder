# 排查：课程与条目的异常（抓不到 / 抓不全 / 多出幽灵课程）

> 入口索引与工作约定在仓库根目录 [`AGENTS.md`](../../AGENTS.md)；本文件是 `.dsh/agents/` 知识库的一部分。

### 幽灵课程：出现了你根本没选的课（或课名是章节名）

症状：设置页「已追踪课程」里出现没选过的课，常见两种长相：

- **课名不是课程名**（章节名 / 帖子标题 / 推荐位标题），0 项作业。已确认实例（2026-09-23）：`NEU-1474956162 · 普通 · 牛顿第二定律` —— courseId 实际是 **SPOC 大学物理**，名字却是论坛帖标题，类型还成了「普通」；
- 类型与事实不符（同一 courseId 的 SPOC 显示成普通），或名字在两次打开之间变来变去。

**已确认的根因（2026-09-23，用真实页面 DOM 定案）**：`course-discovery` 把**课程内部某条内容的链接**当成了课程链接。用户保存的 `/home.htm#/home/spocCourse` DOM 里，右侧「最近发表」的 5 条论坛帖链接长这样：

```html
<a href="https://www.icourse163.org/learn/NEU-1474956162?tid=1476735472#/learn/forumdetail?pid=1353455440">
  <span class="f-thide c-ro-posts_span49">牛顿第二定律</span>
</a>
```

它们**带 `?tid=`**，所以通过了原来的「学习链接」检查；而锚点文本就是**帖子标题**。又因为采集按 `courseId|termId` 去重，5 条帖子被合并成**一条**记录，名字取了 DOM 里的第一条 → 「牛顿第二定律」。该 tid 是 SPOC 的**路由壳** term（空壳），所以 0 条作业；href 不含 `/spoc/`，所以类型判成「普通」。

已修（2026-09-23，三层）：

1. **内容详情链接一律拒绝**：`parseLearnHref` 拒绝 fragment 含 `forum` / `detail` 的链接（`#/learn/forumdetail?pid=`、`#/learn/forum?cid=` 等）。两份拷贝同步改（`src/content/course-discovery.js` 是运行时、`src/shared/icourse163-api.js` 有单测）；
2. **学习页不采集、也不应答探测**（学习页交给 `main.js` 自报；顺带修掉「它同步应答会抢走 main.js 的 sendResponse」）；
3. **弱信号不得给已有课程改名**：只有课程页自报、或记录本来没有名字时才接受这次的名字（`COURSE_LINKS` handler）。

**仍存在的风险**：锚点文本本身不是权威课程名。第 1 条是**拒绝清单**（保守，不会漏课），若将来出现别的「课程内部链接」形态（例如指向某节课时的详情），仍可能新建一条错名记录——正解是给课程名找权威来源（课程页自报 / API），届时按下一条处理。

取证：

1. 在**扩展的** SW Console 跑 `tools/diagnostics/dump-extension-state.js`，看那门课的 `discovered` / `firstSeen` / `lastSeen` / `activeTermId` / `pageUrl`；
2. SW Console 搜 `COURSE_LINKS: registered` —— 这行现在带每门课的 `id="名字"(类型)` 与 `fromCoursePage:`，能直接看出是谁登记的；
3. 怀疑某个页面上的锚点，就在那个页面 Console 跑：

   ```js
   [...document.querySelectorAll('a[href*="/learn/"]')]
     .map(a => ({ text: a.textContent.trim().slice(0, 30), href: a.getAttribute('href') }))
   ```

清理：设置页「已追踪课程」→ **删除**（清掉课程 + 它的作业 + tombstone）。注意**删除不会自动加入忽略列表**，所以根因修好前它可能被同一页面重新登记；「忽略」是另一回事 —— 不再抓取、不计徽章，但列表里仍显示（标注为已忽略）。

### 某个页面「整页都没反应」：先看路径前缀（2026-10）

平台更新架构后，普通 MOOC 的课程页路径从 `/learn/…` 变成 `/mooc/learn/…`（SPOC 的
`/spoc/learn/…` 没变）。这类页面"抓不到"通常不是解析问题，而是**页面里根本没有插件**或
**插件永远不会选它**。按顺序看：

1. **地址栏路径**：`/learn/`、`/mooc/learn/`、`/spoc/learn/` 三种都要被 `manifest.json` 的两个
   content script（`main.js`、`xhr-hook.js`）和 SW 的 `LEARN_TAB_URLS` 同时覆盖——前者决定页面里
   有没有插件，后者决定它会不会被抓取选中。`tests/unit/manifest.test.mjs` 双向锁住了这个耦合。
2. **SW Console 有没有 `Page <id> did not answer`**：有 → 那个标签页里没有内容脚本
   （最典型的原因是「只重载了扩展、没有刷新页面」，见下面「两个操作性陷阱」第 1 条）。
3. **它是不是被 `course-discovery` 当成学习页了**：学习页由 `main.js` 自报身份，`course-discovery`
   故意完全退出（连探测都不回）。所以只要 `isLearnPage()` 认得这个路径、而 main.js 又没被注入，
   这个页面就会"装作有人负责，实际没有"——排查时最容易被误判成"API 挂了"。

路径换了不会影响解析：课程 key 永远是 `learn/` 之后那一段。但**点击跳转目标**目前仍按旧路径 +
hash 生成（见 `backlog.md`，暂缓）。

### 抓不到 / 抓不全条目（排查流程）

平台改版、或老师新增内容类型（如「线上学习任务」「翻转课堂」）时，某门课会「少几条」甚至「一条都没有」。
**按顺序定位，不要凭猜直接改门槛。**

**当前类型门槛**（两份 extractor 副本都是这个规则）：

```
hasSignal（有 deadline 或 分数）
  且（contentType ∈ {2,3,6}
      或 contentType 空缺 且 名字命中 /测验|作业|考试|测试|quiz|exam|homework|test/i）
```

名字正则**只在 contentType 缺失时**启用——否则「期末考试」这类名字会被误判。

排查步骤：

1. **确认症状**：在**扩展的** Service Worker Console（`chrome://extensions` → MOOC Reminder → 「Service Worker」，
   不是网页 Console）跑 `tools/diagnostics/dump-extension-state.js`。
   条目不在 `homework_items` 里 → 抓取/提取问题；在 → 问题在展示层，别往抓取方向查。
2. **看近失日志**：在同一个 Console 搜
   `apiExtractHomework: N 个节点有名字+截止/分数但被类型门槛拦下`。
   这条日志（2026-09 新增，见 `tests/unit/icourse163-api.test.mjs`）会直接列出被拦下的节点名与 `contentType`。
   有 → 就是门槛过滤的，且已经告诉你 contentType 是什么。
3. **看数据里到底有没有**：在课程页面 Console 跑 `tools/diagnostics/dump-page-dto.js`。
   它复刻运行时门槛逐节点给判定，并给出 `gatedOutWithSignal`（有信号却被拦下）与
   `keywordInDto`（DOM 里看到的名字是否出现在 DTO 原文里）。
   - `keywordInDto` 全 `false` → API 数据里**根本没有**这些条目 → 查抓取来源（termId / 哪个 term 装了它）
   - 有节点但 `passesGate: false` → 门槛问题，报告里有它的 contentType
4. **页面不暴露 DTO 时**：脚本返回 `foundDtoIn: null`（部分 SPOC 页只把 `{id}` 空壳挂到
   `window.moocTermDto`，2026-09 实测）。改为 DevTools → Network → 筛 `rpc` → 刷新页面 →
   找响应最大的请求 → Copy response，拿原始响应离线分析。

### 新版学习页的考试抓不到（2026-11，issue #15）

症状：新版普通课程（`/mooc/learn/…/exams`）里明明有「期末考试」，作业/测验都在，唯独考试不进列表；SPOC 的考试正常。

先分清数据在哪：

1. 在课程页 Console 看 DOM：新版考试卡片有 `data-legacy-exam-card` / `data-exam-group`，能看到名称与截止时间；
2. 在同一页面找内联 Flight 数据（不是网络 RPC）：
   ```js
   [...document.querySelectorAll('script')]
     .map(s => s.textContent)
     .filter(t => t.includes('self.__next_f.push'))
     .join('').includes('"outline":')
   ```
   有 `outline.exams` 就说明考试在页面数据里；再搜 `taskType` / `nodeType` / `examId` 看它是否被明确标成 exam。
3. 若 `outline.exams` 为空，而章节树里只有 `contentType:2` 的占位节点，**不要放宽名字门槛**——先看页面自己的考试卡片是否真的已发布，以及 Network 里是否有新的考试接口。

现行兜底：`main.js` → `PAGE_RSC_DATA` → SW 解析 `outline.exams`，按当前 `courseId`+`termId` 匹配后走 `COURSE_API_DATA`；当前页（`/content` 等）没有考试数据时，内容脚本会再同源请求一次 `/exams` 路由的 HTML（只一次，不导航标签页）。SW Console 搜 `Embedded learn-shell outline reported` / `PAGE_RSC_DATA` 可确认是否命中。

### 同一门考试显示两条（完整试卷名 +「期末考试」）（2026-12）

症状：popup 同一课程下出现两条截止时间相同的考试，一条叫「2026-2027学年秋季学期期末试卷」、一条叫「期末考试」，
但平台考试页只有一张考试卡片。

根因：同一门考试有两个数据源——term DTO 的 `chapters[].exam`（完整试卷名、UID 带章节上下文）与新版学习页
Flight 的 `outline.exams[]`（短标题、UID 无章节上下文）。平台 `examId` 相同但标题不同，UID 与标题去重都拦不住。
2026-12 已修：提取器记录并去重平台 id，reconcile 按 `courseId + termId + examId` 合并；旧数据里的两条会在下一次同步自动收成一条，
无需重置数据。取证可看 SW Console 的 `COURSE_API_DATA` / `PAGE_RSC_DATA` 日志与 `homework_items` 里两条考试的
`uid` / `homeworkId` / `examId`。

### 互评作业 / SPOC 考试仍显示「手动确认」（2027-01）

**互评作业**：先看条目字段（SW Console 用 `tools/diagnostics/dump-extension-state.js` 或 `chrome.storage.local.get('homework_items')`）：

- `type: 'homework'`、`enableEvaluation: true`、`usedTryCount > 0`、`scorePubStatus !== 2`、`testId` 非空 → 应该进入 DWR 查询；
- 字段齐全但 `peerReviewDone` 缺失时，看 SW Console 是否出现 `互评状态查询跳过：无法解析 userId`，或 `互评状态查询：N 份待查，成功 0 份`。新版学习页的 userId 由 content script 随 `COURSE_API_DATA` 上报；**重载扩展后必须刷新课程页**，已有标签页里的旧 content script 不会自动更新；
- 新增日志 `互评状态查询 userId 来源：内容脚本页面|SW 回退` 与 `互评 DWR 直连失败：HTTP …` 用来区分「userId 没拿到」「userId 来源不对」「DWR 请求通道失败」。2027-01-01 Quark 的案例是来源为「SW 回退」附近仍能解析出 id，但 SW 直连两次都无结果；现在会优先走发送页面的同源 fetch，SW 直连只作后备；
- 用页面上的 `webUser.id` 直接请求 DWR 若返回 `stepEvaluated:true, stepSelfEvaluated:true`，说明查询参数与登录态正常，问题在 userId 解析或请求通道，而不是筛选条件。

**SPOC 考试**：大学物理（二）等页面的「慕课期末考试」旧卡片在「源课程内容」展开后有明确的
`.j-status`（如「答案已成功提交！请耐心等待成绩公布」）；模拟电子技术基础这类新版卡片则看
「有效提交次数」（如 `1/1`，> 0 即已提交），该数字由 `getNewExamList.rpc` 返回，BATCH 刷新时会
按 term 取回并合并进 DTO；接口失败时才退回页面 DOM。旧版 DTO 里 `score` 是总分、`usedTryCount: 0` 时
**仅凭这些**不能判定；但旧版源课程的内层 test 在 `getLastLearnedMocTermDto` 里有 `userSubmitStatus`（2=已提交），
2027-01-01 已接入 `resolveLegacyExamSubmission()`：客观题另要求 `userEffectStatus !== 0`，主观题只看
`userSubmitStatus`；带 `objectTest`/`subjectTest` 的外层要求所有子项都提交。这样**重新导入课程后，
刷新不必先打开考试页**。
旧版源课程卡片在**折叠时也没有** `.u-examInfoItem` / `.j-status`（2027-01-01 大学物理、模拟电子的折叠 HTML
里都没有；它们是展开后由 `jst-examObjInfoItem` / `jst-examSbjInfoItem` 模板追加的），不要拿初始 DOM
是否存在它来判断来路；`.fIbzU` 是 CSS module 哈希类。两类卡片现在都会自动点标题展开读取。
只有**展开后仍然**没有明确状态、且 API 的 `userSubmitStatus` / `getNewExamList` 的 `usedTryCount`
也都没有明确信号时，才保持「手动确认」。
重载扩展后需要刷新课程页；考试页 DOM 是 API 缺字段时的后备，要重新读取就打开/刷新
`SPOC 的考试列表页`（后台 API 刷新只读 DTO，不会产生 DOM 上报）。可对比
`homework_items` 里的 `examSubmitted`、`examSubmittedSource` 与 SW Console 的
`PAGE_SPOC_EXAMS: N card(s) … from <pageUrl> | classified / updated` 日志。若 Console 完全没有这行，
说明上报的 content script 没在 SPOC 考试页上运行，而不是新卡片没解析出来。

**2027-01-01 真实日志的坑**：用户打开大学物理（二）的「测验与作业」页
（URL 结尾 `#/learn/testlist`，28 张作业/测验卡）后，日志仍是 `classified: 0`。真正的
「考试」菜单是 `#/learn/examlist`（页面左侧菜单「考试」）。从「测验与作业」切到「考试」
只改 hash；新版 content script 会在 `hashchange` 后 800ms/2500ms 补报，所以先看日志里的
`from` 是否已变成 examlist。不要用 testlist 页的 28 张卡判断考试检测失败。

**2027-01-01 重新导入 / 清空数据后考试全部「手动确认」**：点击刷新时插件只打开一个
`#/learn/testlist` 临时页是正常的——该页负责 API 批量刷新。以前 SPOC 考试只能靠
DOM，重新导入后没有打开过考试页就丢了状态。现在：

- 旧版期末考试：从 `getLastLearnedMocTermDto` 内层 test 的 `userSubmitStatus` 判定（见上）；
- 新版「期中考试」：BATCH 时顺带请求 `courseBean.getNewExamList.rpc`，把 `usedTryCount` 合并进 DTO
  后判定；拿不到该接口时才退回 DTO `parts[]` 或考试页「有效提交次数」。

所以重新导入后点刷新应自动恢复，考试页只是后备。若刷新后仍全手动：确认扩展已重载
（旧 content script 没有新提取器）、看 SW Console 的 `COURSE_API_DATA` 提取日志；
仍无法判断时，提供考试节点的字段名（不要 Cookie/userId）即可继续排查。

**两类考试卡默认折叠**：
- 新版（模拟电子「期中考试」）折叠时 React 不渲染「有效提交次数」那一行，DOM 里只有标题和阶段；
- 旧版源课程考试（大学物理「慕课期末考试」、模拟电子「模拟电子技术基础期末考试试卷」）折叠时
  没有 `.u-examInfoItem` / `.j-status`，展开后才由模板追加。

2027-01-01 修复后 content script 会先点标题展开（新版 `.fBcjZ`、旧版 `.j-titleBox`）、等详情
出现（最多 2 秒）再读取，读到证据后恢复折叠；证据按卡片 id 缓存在页面内存里。因此
`PAGE_SPOC_EXAMS` 可能要等一两秒才出现，而 `REQUEST_COURSE_LINKS` 的存活应答会先返回。
如果日志仍然 `classified: 0`，先确认当时展开后卡片里确实有状态/次数；如果没有，
把当前展开卡片的 outerHTML（不是整页）发来。

看这行日志的三个数：

- `pageUrl` 的 hash 不是考试列表路由（或卡片数远多于考试卡片数，如 2027-01-01 大学物理的 28 张）→ 当前在内容/测验页，页面上没有考试的 `.j-status`，需要真正打开「考试」栏目；
- `classified: 0` → 页面上没有可识别的明确状态（可能不在考试页，或卡片没有 `.j-status`/有效提交次数）；
- `classified > 0` 但 `updated: 0` → 状态读到了但未匹配到存储条目：核对日志里的卡片标题。大学物理（二）的真实卡片同时有外层 `h4.j-name`「期末考试」和内层 `.u-examInfoItem h4.j-name.tname`「慕课期末考试」，代码必须取内层（2027-01-01 修复）。

### 只抓到几条，而且名字很通用（「本周作业」这类）

症状：DTO 里节点数明显多于界面条数，而留下的名字是「本周作业 / 本周测验 / 本周测试」这种通用名。2026-10-21 的实例：智慧慕课 `NEU-1002123005`（`/mooc/learn/…/assessments?tid=1488158441`）八周共 16 条，界面只剩 3 条。

根因：提取末尾的同名去重。平台按周复用同一个作业名，旧的纯名字比较把跨章节的同名条目当噪音删掉。已修：合并只在同一 `chapterId + lessonId` 容器内生效，见 [extraction.md](extraction.md) 的「同名条目的去重」。

取证（不需要 popup）：

1. 课程页 Console 复现 `getLastLearnedMocTermDto`（`termId` 取地址栏 `?tid=`），按章列出 `homeworks` / `quizs` 的 `name` / `deadline` / `totalScore`；
2. 比较三个数：**节点总数 / 有信号 / 不同名字**。不同名字数 == 界面条数，就是命中。

它和「类型门槛」一样表现为「少几条」，区别是**留下的条目名字重复度高**、且「有信号」数远大于界面数。不要因此去放宽 contentType 门槛。

### 两个操作性陷阱（先确认，再怀疑代码）

1. **重载扩展不会给已打开的页面补注入 content script。** 在 `chrome://extensions` 点刷新后，
   所有已打开的学习页都会失去内容脚本：`PAGE_OPENED` 不再发出、`course-discovery` 不再上报课程、
   SW 发去的消息也没有接收方。**完整恢复步骤是「重载扩展 → 再刷新页面」**，只做前者会出现
   「扩展看着是活的，但一点都抓不到」。SW 侧对这种情况会退到临时代理页兜底（见 `performPeriodicScrape`
   的逐个标签页尝试），但**内容脚本侧只能靠页面刷新恢复**。
2. **`course-discovery` 对同一个页面只上报一次**（`reported` 去重），`main.js` 也只在**页面加载时**登记自己的课程。所以「清除数据 / 删除课程」之后，已经打开的课程页不会再上报。为此 SW **每轮抓取开始时**都会问所有已打开的 icourse163 页面一次（`REQUEST_COURSE_LINKS` → `askOpenPagesToReport`），用户不必手动刷新页面。三个要点：
   - **问的是所有 icourse163 页面**，不只是学习页：「我的课程」页是锚点最全的来源；
   - **学习页上没有任何 `/learn/` 锚点**，所以它靠 `main.js` 自报本页身份（见「消息协议」）。
     2026-09-21 之前只问锚点，于是「清除数据 → 刷新」永远抓不到东西（页面上根本没有可采集的链接，
     只有重新打开页面才会走 `init()` 的注册路径）；
   - **每个页面的应答都设了 1.5 秒上限**（`PAGE_ANSWER_TIMEOUT_MS`）。`chrome.tabs.sendMessage`
     对冻结/已卸载的后台页面**永远不会 settle**，无上限的 await 会让整次抓取无声消失（日志停在
     `Periodic scrape started`），所以这里刻意并行发问 + 逐一限时 + 每个不应答的页面都打日志。
3. **长期挂在后台的课程页会被浏览器冻结或卸载（Memory Saver），这类页面帮不上任何忙**：它没有内容脚本，既不能上报课程，也不能接手 `BATCH_API_FETCH`——「不切到那个页面就抓不到」正是这么来的。所以：
   - 课程登记不能只靠页面加载：**每轮抓取都问一遍**（同上），把「谁能回答」这件事变成常态；
   - `BATCH_API_FETCH` **只发给刚应答过探针的页面**。以前按 `lastAccessed` 挑一个就发，挑中冻结页会白等 90 秒超时并把整轮抓取判失败（尽管下面几行就有代理页兜底）；
   - 一个应答的页面都没有时用临时代理页（新建的页面不会被冻结）。
   排查时跑 `tools/diagnostics/dump-extension-state.js`：它列出每个页面的 `discarded`（是否已被卸载）与 `answered`（此刻是否应答），并顺手让能应答的页面重新登记课程。

另外：**任何提前 return 都必须留下用户可见的痕迹。** `performPeriodicScrape` 曾有一条完全静默的
`apiCourses.length === 0` 出口，导致 popup 空白却查不到任何原因；现已按「无课程 / 只有手动条目 /
全部被忽略」三种情况分别写日志与 `sync_errors`。

> [!IMPORTANT]
> **不要靠猜放宽门槛。** 让「有名字 + 有截止/分数」却被拒的节点静默消失，正是 2026-09
> 「线上学习任务抓不到」排查困难的根因——contentType 成了不可诊断的黑盒。近失日志就是为此加的；
> 任何放宽门槛的改动都必须先由上面第 2、3 步拿到证据。

---
