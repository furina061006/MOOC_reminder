/**
 * Content Script — MOOC Reminder
 *
 * Injected into icourse163.org/learn/*, /mooc/learn/* and /spoc/learn/* pages.
 * Responsibilities:
 *   1. Handle BATCH_API_FETCH requests from background SW
 *   2. Page-context API proxy (same-origin XHR bypasses CSRF origin check)
 *   3. SPOC: read real termId from window.moocTermDto.id via WAR script injection
 *   4. Check page-hook data captured by xhr-hook.js (DOM bridge)
 *
 * This script runs at document_idle.
 */

(async function () {
  'use strict';

  // ─── Utilities ──────────────────────────────────────────

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  // Course key = the path segment right after `learn/`, on every route the
  // platform has served: /learn/{key}, /mooc/learn/{key}[/{section}] (2026-10
  // MOOC shell), /spoc/learn/{key}. `isSpoc` stays a pure prefix test — the SPOC
  // route did not move, so a /mooc/learn/ page is a MOOC page and must keep being
  // registered as one (invariant 9: only a real SPOC page may prove SPOC).
  function parseCourseUrl(url) {
    try {
      const urlObj = new URL(url);
      const pathParts = urlObj.pathname.split('/').filter(Boolean);
      const isSpoc = pathParts.includes('spoc');
      const learnIndex = pathParts.indexOf('learn');
      const schoolCourseId = learnIndex >= 0 ? pathParts[learnIndex + 1] : '';
      const termId = urlObj.searchParams.get('tid') || '';
      const dashIndex = schoolCourseId.indexOf('-');
      const school = dashIndex >= 0 ? schoolCourseId.substring(0, dashIndex) : '';
      return { schoolCourseId, school, courseId: schoolCourseId, termId, isSpoc };
    } catch {
      return { schoolCourseId: '', school: '', courseId: '', termId: '', isSpoc: false };
    }
  }

  // Best-effort course name from the page itself. Only used for display, and the
  // SW never overwrites a non-empty stored name with an empty one, so a miss here
  // is harmless.
  function readCourseName() {
    var name = '';
    try {
      var el = document.querySelector('h1, .course-name, [class*="courseTitle"], .m-coursename');
      if (el) name = el.textContent.trim();
    } catch { /* ignore */ }
    if (!name) {
      try { name = document.title.replace(/[_-]\s*中国大学MOOC.*$/i, '').trim(); } catch { /* ignore */ }
    }
    return name;
  }

  /**
   * 读当前登录用户 id，供 SW 的 DWR 互评查询使用。页面上下文里通常同时有
   * window.webUser 和顶栏「个人中心」链接；content script 是隔离世界，不能
   * 直接读 window，所以优先用 xhr-hook-page.js 写入的 data 属性，再退回 DOM。
   */
  function readPageUserId() {
    try {
      var attr = document.documentElement.getAttribute('data-mooc-userid');
      if (/^\d{4,}$/.test(attr || '')) return attr;
    } catch { /* ignore */ }
    try {
      var links = document.querySelectorAll('a[href*="userId="]');
      for (var i = 0; i < links.length; i++) {
        var href = links[i].getAttribute('href') || '';
        var m = /[?&]userId=(\d{4,})/.exec(href);
        if (m) return m[1];
      }
    } catch { /* ignore */ }
    try {
      for (var s = 0; s < document.scripts.length; s++) {
        var text = document.scripts[s].textContent || '';
        if (text.indexOf('webUser') === -1 && text.indexOf('userId') === -1) continue;
        var hit = /webUser\s*=\s*\{[\s\S]{0,4000}?\bid\s*:\s*["'](\d{4,})["']/.exec(text)
          || /["']webUser["']\s*:\s*\{[\s\S]{0,4000}?["']id["']\s*:\s*["'](\d{4,})["']/.exec(text)
          || /["']userId["']\s*:\s*["']?(\d{4,})["']?/.exec(text);
        if (hit) return hit[1];
      }
    } catch { /* ignore */ }
    return '';
  }

  // 互评 DWR 由页面上下文发出时 Origin 是课程站，且登录态与页面一致。SW 直连
  // 保留为后备；部分浏览器/环境下 SW 携带 Origin 的请求会被 DWR 拒绝。
  var EVALUATE_DWR_URL = 'https://www.icourse163.org/dwr/call/plaincall/MocEvaluateBean.getEvaluateStatus.dwr';

  function spocText(node) {
    return node ? String(node.textContent || '').replace(/\s+/g, ' ').trim() : '';
  }

  function readSpocCardTitle(card) {
    // 课程页当前结构：新版卡 .fBcjZ；旧版考试卡有两层标题——外层
    // h4.j-name「期末考试」（卡片标题）和内层 .u-examInfoItem h4.j-name.tname
    // 「慕课期末考试」（插件存储、与 SW 匹配时使用的子考试名）。必须先取内层，
    // 否则会把状态写不到任何条目上。都没有时从卡片文本首段兜底。
    var selectors = [
      '.fBcjZ',
      '.u-examInfoItem .j-name',
      '.j-name.tname',
      '.tname',
      '.j-name',
      'h1', 'h2', 'h3', 'h4'
    ];
    for (var i = 0; i < selectors.length; i++) {
      var el = card.querySelector(selectors[i]);
      var text = spocText(el);
      if (text) return text;
    }
    var cardText = spocText(card);
    var m = /^(.*?)\s*(?:提交截止时间|考试说明|总分)/.exec(cardText);
    return m && m[1] ? m[1].trim() : '';
  }

  function readSpocCardStatusText(card) {
    var nodes = card.querySelectorAll('.j-status');
    var parts = [];
    for (var i = 0; i < nodes.length; i++) {
      var text = spocText(nodes[i]);
      if (text && parts.indexOf(text) === -1) parts.push(text);
    }
    return parts.join(' ');
  }

  function readSpocCardValidSubmissionText(card) {
    var m = /有效提交次数\s*[:：]?\s*\d+(?:\s*\/\s*\d+)?/.exec(spocText(card));
    return m ? m[0] : '';
  }

  function readSpocCardButton(card) {
    // 旧版 .j-examBtn；新版 Ant Design 的 .ant-btn。没有按钮的折叠卡也允许，
    // 只靠 .j-status / 有效提交次数 判定。
    var btn = card.querySelector('.j-examBtn')
      || card.querySelector('.ant-btn')
      || card.querySelector('button');
    if (!btn) return { text: '', disabled: false };
    var disabled = false;
    try {
      disabled = btn.disabled === true
        || btn.hasAttribute('disabled')
        || btn.classList.contains('u-btn-disabled')
        || btn.classList.contains('ant-btn-disabled')
        || btn.getAttribute('aria-disabled') === 'true';
    } catch { /* ignore */ }
    return { text: spocText(btn), disabled: disabled };
  }

  var spocCardDetailCache = {};
  var spocReportInFlight = null;

  function spocCardHasDetail(card) {
    // 新版卡片：.hxSoQ / 有效提交次数；旧版源课程考试：.u-examInfoItem / .j-status。
    // 两种卡片折叠时这些详情都不在 DOM 里。
    return !!(card.querySelector('.hxSoQ')
      || card.querySelector('.u-examInfoItem')
      || card.querySelector('.j-status')
      || spocText(card).indexOf('有效提交次数') !== -1);
  }

  function spocCardHeader(card) {
    // 新版卡片标题在 .fBcjZ；旧版考试卡片标题在 .j-titleBox。只点标题区域，
    // 不点「进入考试」。
    return card.querySelector('.fBcjZ')
      || card.querySelector('.j-titleBox')
      || card.querySelector('.titleBox')
      || card.firstElementChild
      || null;
  }

  function collectNewSpocCards() {
    var cards = [];
    try {
      var seen = [];
      function add(card) {
        if (!card || seen.indexOf(card) !== -1) return;
        seen.push(card);
        cards.push(card);
      }
      var byClass = document.querySelectorAll('.fIbzU');
      for (var i = 0; i < byClass.length; i++) add(byClass[i]);
      // .fBcjZ 是新版考试标题；向上找最近的数字 id 容器，类名变化时仍能找到卡片。
      var titles = document.querySelectorAll('.fBcjZ');
      for (var j = 0; j < titles.length; j++) {
        var node = titles[j];
        while (node && node !== document.body) {
          if (node.id && /^\d+$/.test(node.id)) { add(node); break; }
          node = node.parentElement;
        }
      }
    } catch { /* ignore */ }
    return cards;
  }

  function collectLegacyExamCards() {
    var cards = [];
    try {
      var seen = [];
      function add(card) {
        if (!card || seen.indexOf(card) !== -1) return;
        seen.push(card);
        cards.push(card);
      }
      // 大学物理（二）/ 模拟电子源课程的期末考试卡：.eaxmListItem 是平台给
      // 考试卡的标记；也接受考试列表容器里的 .u-quizHwListItem。
      var byClass = document.querySelectorAll('.u-quizHwListItem.eaxmListItem');
      for (var i = 0; i < byClass.length; i++) add(byClass[i]);
      var byContainer = document.querySelectorAll('.u-learn-exam-list-page .u-quizHwListItem');
      for (var j = 0; j < byContainer.length; j++) add(byContainer[j]);
      // 已经展开的旧卡保留在候选里，供读取和缓存复用。
      var infoNodes = document.querySelectorAll('.u-quizHwListItem .u-examInfoItem');
      for (var k = 0; k < infoNodes.length; k++) {
        var ancestor = infoNodes[k];
        while (ancestor && ancestor !== document.body) {
          if (ancestor.classList && ancestor.classList.contains('u-quizHwListItem')) {
            add(ancestor);
            break;
          }
          ancestor = ancestor.parentElement;
        }
      }
    } catch { /* ignore */ }
    return cards;
  }

  function collectSpocExamCards() {
    var cards = collectNewSpocCards();
    try {
      var legacy = collectLegacyExamCards();
      for (var i = 0; i < legacy.length; i++) {
        if (cards.indexOf(legacy[i]) === -1) cards.push(legacy[i]);
      }
    } catch { /* ignore */ }
    return cards;
  }

  function waitForSpocCardDetails(cards, timeoutMs) {
    return new Promise(function (resolve) {
      var start = Date.now();
      (function check() {
        var allReady = true;
        for (var i = 0; i < cards.length; i++) {
          if (!spocCardHasDetail(cards[i])) { allReady = false; break; }
        }
        if (allReady || Date.now() - start >= timeoutMs) { resolve(allReady); return; }
        setTimeout(check, 120);
      })();
    });
  }

  /**
   * SPOC 考试列表的提交证据有两种：
   *   - 旧版/源课程卡片：.j-status 的「答案已成功提交…」；
   *   - 新版卡片（2026-10 改版）：.hxSoQ 里的「有效提交次数：1/1」。
   *
   * 两类卡片默认折叠时详情都不在 DOM 里：
   *   - 新版：.hxSoQ / 有效提交次数（React 条件渲染）；
   *   - 旧版源课程考试：.u-examInfoItem / .j-status（模板在展开时才追加）。
   * 因此先点标题展开卡片、等详情渲染后读取，再恢复折叠。只点标题，不点
   * 「进入考试」。读到的证据按数字卡片 id 缓存在内存里，同一页面的后续重试
   * 不再重复点击，也避免 SW 的周期探测反复闪烁页面。
   *
   * 旧版卡片展开后才会有 .u-examInfoItem；折叠时不能用它存在与否判断来路。
   * 新版卡片的 .fIbzU 是 CSS module 哈希类：除了按类名，还会从 .fBcjZ 标题
   * 向上找数字 id 容器，兼容类名变化。
   */
  async function readSpocExamStatuses() {
    var expanded = [];
    try {
      var candidateCards = collectSpocExamCards();
      for (var n = 0; n < candidateCards.length; n++) {
        var card = candidateCards[n];
        if (spocCardHasDetail(card)) continue;
        if (card.id && spocCardDetailCache[card.id]) continue;
        var header = spocCardHeader(card);
        if (!header) continue;
        header.click();
        expanded.push({ id: card.id || '', card: card });
      }
      if (expanded.length > 0) {
        var targets = [];
        for (var t = 0; t < expanded.length; t++) targets.push(expanded[t].card);
        await waitForSpocCardDetails(targets, 2000);
        // 旧版模板插入后 JST 还要填文本；给状态一个很短的缓冲，避免读到空壳。
        await sleep(200);
      }
    } catch { /* ignore */ }

    var exams = [];
    var seen = {};
    var seenCards = [];

    function addCard(card) {
      if (!card || seenCards.indexOf(card) >= 0) return;
      seenCards.push(card);
      var title = readSpocCardTitle(card);
      if (!title) return;
      var statusText = readSpocCardStatusText(card);
      var validSubmissionText = readSpocCardValidSubmissionText(card);
      var button = readSpocCardButton(card);
      var cached = card.id && spocCardDetailCache[card.id];
      if (cached) {
        if (!statusText) statusText = cached.statusText || '';
        if (!validSubmissionText) validSubmissionText = cached.validSubmissionText || '';
        if (!button.text) {
          button = { text: cached.buttonText || '', disabled: !!cached.buttonDisabled };
        }
      }
      var key = [title, statusText, button.text, button.disabled, validSubmissionText].join('|');
      if (seen[key]) return;
      seen[key] = true;
      exams.push({
        title: title,
        statusText: statusText,
        buttonText: button.text,
        buttonDisabled: button.disabled,
        validSubmissionText: validSubmissionText
      });
    }

    try {
      var legacyCards = document.querySelectorAll('.u-quizHwListItem');
      for (var i = 0; i < legacyCards.length; i++) addCard(legacyCards[i]);

      var currentNewCards = collectNewSpocCards();
      for (var j = 0; j < currentNewCards.length; j++) addCard(currentNewCards[j]);

      var idCards = document.querySelectorAll('[id]');
      for (var k = 0; k < idCards.length; k++) {
        var idCard = idCards[k];
        if (!/^\d+$/.test(idCard.id || '')) continue;
        if (spocText(idCard).indexOf('有效提交次数') === -1) continue;
        addCard(idCard);
      }

      // 记下展开后读到的证据（按考试 id），供同一页面的后续上报复用；
      // 新版（有效提交次数）与旧版（.j-status）都缓存。
      var afterCards = collectSpocExamCards();
      for (var c = 0; c < afterCards.length; c++) {
        var current = afterCards[c];
        var valid = readSpocCardValidSubmissionText(current);
        var status = readSpocCardStatusText(current);
        if (current.id && (valid || status)) {
          var currentButton = readSpocCardButton(current);
          spocCardDetailCache[current.id] = {
            statusText: status,
            validSubmissionText: valid,
            buttonText: currentButton.text,
            buttonDisabled: currentButton.disabled
          };
        }
      }
    } catch { /* ignore */ }

    try {
      for (var e = 0; e < expanded.length; e++) {
        var entry = expanded[e];
        var cardNow = entry.id
          ? (document.getElementById(entry.id) || entry.card)
          : entry.card;
        if (!cardNow || !document.contains(cardNow)) continue;
        // 只有确实展开出**证据**的卡片才收起；详情还在加载 / 没有明确
        // 状态时保持展开，下一次上报可以直接读取，也不会来回点击。
        if (!spocCardHasDetail(cardNow)) continue;
        var evidence = readSpocCardStatusText(cardNow) || readSpocCardValidSubmissionText(cardNow);
        if (!evidence) continue;
        var headerNow = spocCardHeader(cardNow);
        if (headerNow) headerNow.click();
      }
    } catch { /* ignore */ }
    return exams;
  }

  async function reportSpocExamStatuses() {
    var meta = parseCourseUrl(window.location.href);
    if (!meta || !meta.isSpoc || !meta.courseId) return false;
    // 展开折叠卡片最多要等 2 秒。多个触发点（页面加载 / 3 秒重试 / 批量 API /
    // REQUEST_COURSE_LINKS）可能重叠，共用同一个进行中的 Promise，避免同一张
    // 卡片被双击展开又收起。
    if (spocReportInFlight) return spocReportInFlight;
    spocReportInFlight = (async function () {
      try {
        var exams = await readSpocExamStatuses();
        if (!exams.length) return false;
        var realTid = '';
        try { realTid = document.documentElement.getAttribute('data-mooc-real-termid') || ''; } catch { /* ignore */ }
        await chrome.runtime.sendMessage({
          type: 'PAGE_SPOC_EXAMS',
          courseId: meta.courseId,
          // SPOC 页面同时有路由 term（老师/新版考试）和真实 term（源课程内容）。
          // 两个 term 下都可能出现同名考试，必须一起交给 SW 才能都匹配到条目。
          termId: realTid || '',
          routeTermId: meta.termId || '',
          // 记录派发页面的 hash 路由，日志里能直接看出是内容页还是考试页。
          pageUrl: window.location.href,
          exams: exams
        });
        return true;
      } catch (e) {
        console.debug('[MOOC Reminder] SPOC exam status report failed:', e.message);
        return false;
      }
    })();
    try {
      return await spocReportInFlight;
    } finally {
      spocReportInFlight = null;
    }
  }

  /**
   * Report THIS page's own course identity to the SW.
   *
   * course-discovery.js can only harvest `/learn/{id}?tid={tid}` anchors, and a
   * course page has none (its SPA menu is `data-menu-id="/learn/..."`, not a
   * link) — so when the user clears the data / deletes a course, the SW's
   * "re-discovery" pass used to come back empty from exactly the pages that know
   * the answer, and the course list stayed empty until the user reloaded a page
   * (a page load re-runs init(), which registers the course via COURSE_UPDATE /
   * the xhr hook). This handler closes that hole: the SW asks, we answer with
   * what this page already knows about itself.
   *
   * Two messages, mirroring what init()/batchApiFetch already send:
   *  - COURSE_LINKS carries the ROUTE term (`?tid=`) + courseType.
   *  - COURSE_UPDATE carries the SPOC active term + routeUrl (不变量 5/6: 路由
   *    term 与 active term 不可混用；buildApiCourseList 用两者做并集).
   *
   * SPOC is proven by the URL prefix ONLY — the same rule init() uses. The
   * `data-mooc-real-termid` bridge attribute is NOT proof: it is injected on
   * every learn page and a MOOC page exposes `window.moocTermDto` too, so using
   * its presence here would register a MOOC course as SPOC and send its clicks
   * to /spoc/learn/. `/mooc/learn/` (the 2026-10 MOOC route) is likewise NOT
   * SPOC — only `/spoc/learn/` is.
   */
  async function reportOwnCourseIdentity() {
    var meta = parseCourseUrl(window.location.href);
    if (!meta || !meta.courseId || !meta.termId) return false;

    var courseName = readCourseName();
    var isSpoc = meta.isSpoc === true;
    var realTid = null;
    try { realTid = document.documentElement.getAttribute('data-mooc-real-termid'); } catch { /* ignore */ }

    try {
      await chrome.runtime.sendMessage({
        type: 'COURSE_LINKS',
        courses: [{
          courseId: meta.courseId,
          termId: meta.termId,
          courseName: courseName,
          courseType: isSpoc ? 'spoc' : 'mooc'
        }],
        // The route this page is actually on (/learn/… or /mooc/learn/…). The SW
        // freezes it as course.pageUrl, so clicking the course later reopens the
        // same route family the user really uses: old courses keep the old URL,
        // new-route courses get the new one. The SW only accepts it from a real
        // course page and only after isIcCourseLearnUrl validation.
        routeUrl: window.location.href
      });
    } catch { /* SW asleep — the scrape that asked for this is retried by the user */ }

    if (isSpoc && realTid) {
      try {
        await chrome.runtime.sendMessage({
          type: 'COURSE_UPDATE',
          courseId: meta.courseId,
          activeTermId: realTid,
          courseName: courseName,
          courseType: 'spoc',
          routeUrl: window.location.href
        });
      } catch { /* ignore */ }
    }

    console.log('[MOOC Reminder] Reported own course identity:', meta.courseId, 'routeTid=' + meta.termId, 'spoc=' + isSpoc);
    return true;
  }

  // ─── New learn shell: server-rendered term outline ──────
  // 2026-10 起普通课程改用 Next.js 外壳，考试数据不再可靠地出现在
  // getLastLearnedMocTermDto 的 DTO 里，而是作为 React Flight 数据内联在页面
  // <script> 里（`self.__next_f.push([1,"…"])`）。把原始脚本文本转给 SW 解析：
  // 解析器与 chrome/DOM 无关，可单测（src/shared/next-flight.js）。
  var lastEmbeddedOutlineKey = '';
  var embeddedOutlineFetchTried = false;

  // 只跳过「同一个页面 + 同一份 Flight 文本」：F5 或 SPA 重新渲染后，考试提交
  // 状态会出现在新的 Flight 文本里；每次刷新都重报一次，否则 examSubmitted
  // 永远不会更新（这也是 /exams 页面改版后自动检测能生效的前提）。
  function embeddedOutlineReportKey(text) {
    var h = 2166136261;
    for (var i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return window.location.href + '|' + text.length + '|' + (h >>> 0).toString(16);
  }

  function collectNextFlightText(root) {
    var chunks = [];
    var scripts = root.querySelectorAll('script');
    for (var i = 0; i < scripts.length; i++) {
      var text = scripts[i].textContent || '';
      if (text.indexOf('self.__next_f.push') !== -1) chunks.push(text);
    }
    return chunks.join('\n');
  }

  function readNextFlightScriptText() {
    return collectNextFlightText(document);
  }

  // 内容页/作业页自己的 Flight 数据不一定带 outline.exams；考试列表页才是权威
  // 来源。仅在当前页解析不到时，同源拉一次考试路由的 HTML（服务端已渲染好
  // Flight 数据），不导航用户标签页。
  function buildExamsRouteUrl() {
    try {
      var url = new URL(window.location.href);
      var m = url.pathname.match(/^(\/(?:mooc\/)?learn\/[^/]+)\//);
      if (!m) return '';
      url.pathname = m[1] + '/exams';
      url.hash = '';
      return url.toString();
    } catch { return ''; }
  }

  async function fetchExamsOutlineText() {
    if (embeddedOutlineFetchTried) return '';
    embeddedOutlineFetchTried = true;
    var target = buildExamsRouteUrl();
    if (!target || target === window.location.href) return '';
    try {
      var resp = await fetch(target, { credentials: 'include' });
      if (!resp || !resp.ok) return '';
      var html = await resp.text();
      var doc = new DOMParser().parseFromString(html, 'text/html');
      return collectNextFlightText(doc);
    } catch (e) {
      console.debug('[MOOC Reminder] Exams-route Flight fetch failed:', e.message);
      return '';
    }
  }

  async function sendEmbeddedOutline(text, meta) {
    if (!text) return null;
    try {
      return await chrome.runtime.sendMessage({
        type: 'PAGE_RSC_DATA',
        course: {
          courseId: meta.courseId,
          termId: meta.termId,
          courseName: readCourseName(),
          schoolName: '',
          courseType: 'mooc',
          pageUrl: window.location.href
        },
        text: text,
        userId: readPageUserId()
      });
    } catch (e) {
      console.debug('[MOOC Reminder] Embedded outline report failed:', e.message);
      return null;
    }
  }

  async function reportEmbeddedOutline() {
    var meta = parseCourseUrl(window.location.href);
    if (!meta || !meta.courseId || !meta.termId || meta.isSpoc) return false;

    var currentText = readNextFlightScriptText();
    var key = embeddedOutlineReportKey(currentText);
    if (key === lastEmbeddedOutlineKey) return false;

    var resp = await sendEmbeddedOutline(currentText, meta);
    if (!resp || !resp.found) {
      var remoteText = await fetchExamsOutlineText();
      if (remoteText) resp = await sendEmbeddedOutline(remoteText, meta);
    }
    if (resp && resp.found) {
      lastEmbeddedOutlineKey = key;
      console.log('[MOOC Reminder] Embedded learn-shell outline reported, exam items:', resp.itemCount);
      return true;
    }
    return false;
  }

  // ─── Initialization ─────────────────────────────────────

  async function init() {
    // 尽早注册消息监听器，确保 BATCH_API_FETCH 不丢失
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || typeof msg !== 'object') return false;
      // SW 请求互评 DWR 时优先走本页：同源 POST，Origin 与页面一致，不依赖
      // chrome-extension:// 环境的 CORS/请求头行为。SW 仍保留直连后备。
      if (msg.type === 'EVALUATE_DWR_FETCH') {
        if (msg.url !== EVALUATE_DWR_URL) {
          try { sendResponse({ success: false, error: 'Unexpected URL' }); } catch { /* port closed */ }
          return false;
        }
        fetch(EVALUATE_DWR_URL, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'text/plain; charset=UTF-8' },
          body: String(msg.body || '')
        }).then(function (resp) {
          return resp.text().then(function (text) {
            return { success: !!resp.ok, status: resp.status, text: text };
          });
        }).then(function (result) {
          try { sendResponse(result); } catch { /* port closed */ }
        }).catch(function (e) {
          try { sendResponse({ success: false, error: e.message }); } catch { /* port closed */ }
        });
        return true;
      }
      if (msg.type === 'BATCH_API_FETCH') {
        console.log('[MOOC Reminder] BATCH_API_FETCH received, courses:', (msg.courses||[]).length);
        batchApiFetch(msg.courses || []).then(results => {
          console.log('[MOOC Reminder] BATCH_API_FETCH done, results:', results.length);
          try { sendResponse(results || []); } catch {}
          // The DOM statuses are authoritative for old SPOC exam cards. Report
          // after the API batch has created/updated the items.
          reportSpocExamStatuses().catch(function () { /* non-fatal */ });
          // A temporary proxy can outlive the Service Worker that initiated it.
          // This completion message lets a revived worker clean up the owned tab
          // after every COURSE_API_DATA delivery has finished.
          if (msg.proxyJobId) {
            chrome.runtime.sendMessage({
              type: 'TEMPORARY_PROXY_BATCH_COMPLETE',
              proxyJobId: msg.proxyJobId,
              resultCount: Array.isArray(results) ? results.length : 0
            }).catch(function() {});
          }
        }).catch(err => {
          console.warn('[MOOC Reminder] BATCH_API_FETCH error:', err.message);
          try { sendResponse([]); } catch {}
        });
        return true;
      }
      if (msg.type === 'REQUEST_COURSE_LINKS') {
        reportOwnCourseIdentity()
          // 每次被抓取询问时都顺带试一次：用户可能在扩展重载前就打开了页面，
          // 页面加载时的首次上报已经错过。
          .then(function (reported) {
            // SW 对每个页面的存活探测只等 1.5 秒；展开折叠的 SPOC 考试卡片
            // 可能还要再等 2 秒。先送回存活应答，慢的 DOM/API 上报在后台补做。
            try { sendResponse({ success: reported }); } catch { /* port closed */ }
            reportEmbeddedOutline().catch(function () { /* non-fatal */ });
            reportSpocExamStatuses().catch(function () { /* non-fatal */ });
          })
          .catch(function () { try { sendResponse({ success: false }); } catch { /* port closed */ } });
        return true;
      }
      return false;
    });

    // ═══ 读取 SPOC 真实 termId（page window.moocTermDto.id）═══
    // 用 web_accessible_resource 绕过 CSP（chrome-extension:// origin 在白名单内）
    try {
      var realTid = await new Promise(function(resolve) {
        var s = document.createElement('script');
        s.src = chrome.runtime.getURL('src/content/spoc-tid-bridge.js');
        s.onload = function() {
          s.remove();
          resolve(document.documentElement.getAttribute('data-mooc-real-termid'));
        };
        s.onerror = function() { s.remove(); resolve(null); };
        (document.head || document.documentElement).appendChild(s);
      });
      if (realTid) {
        console.log('[MOOC Reminder] SPOC real termId:', realTid);
        // 持久化到 storage，后续后台刷新直接可用
        var spocMeta = parseCourseUrl(window.location.href);
        if (spocMeta && spocMeta.isSpoc && spocMeta.courseId) {
          // 从页面读取课程名称
          var spocPageName = readCourseName();
          chrome.runtime.sendMessage({
            type: 'COURSE_UPDATE',
            courseId: spocMeta.courseId,
            activeTermId: realTid,
            courseName: spocPageName,
            courseType: 'spoc',
            // The URL the browser actually opened. It is the only source that
            // pairs the /spoc/learn/ prefix with the route shell `tid` — the
            // API termId differs from the route termId and must not be used to
            // rebuild a clickable URL (see CLAUDE.md「两者不可混用」).
            routeUrl: window.location.href
          }).catch(function(){});
          console.log('[MOOC Reminder] SPOC real termId persisted for', spocMeta.courseId, 'name:', spocPageName);
        }
      }
    } catch(e) { console.debug('[MOOC Reminder] tid injection error:', e.message); }

    // ═══ 新版学习页：把内联的 React Flight 数据交给 SW ═══
    reportEmbeddedOutline().catch(function () { /* non-fatal */ });

    // ═══ SPOC 旧版考试列表：提交状态只在 DOM 的 .j-status 里 ═══
    reportSpocExamStatuses().catch(function () { /* non-fatal */ });
    // PAGE_OPENED can trigger a background refresh that creates the exam item
    // just after this page loaded; retry once after it has landed.
    setTimeout(function () {
      reportSpocExamStatuses().catch(function () { /* non-fatal */ });
    }, 3000);

    // ═══ 检查 xhr-hook.js 拦截到的页面 API 响应 ═══
    checkPageHookData();

    // ═══ 通知 SW「课程页刚打开」：SW 节流后触发全课程刷新 ═══
    // 事件驱动调度的主入口——用户主动来 MOOC 时刷新数据最及时，
    // 周期 alarm（默认 12h）只作兜底
    try {
      chrome.runtime.sendMessage({ type: 'PAGE_OPENED' }).catch(function() {});
    } catch (e) { console.debug('[MOOC Reminder] PAGE_OPENED send failed:', e.message); }

    // SPA 菜单切换（测验与作业 ↔ 考试）只改 hash，不会重新加载页面，init()
    // 的首次上报已经错过。等新路由渲染后补报两次；in-flight 保护和卡片缓存
    // 让重复触发不会反复展开同一张卡。
    window.addEventListener('hashchange', function () {
      [800, 2500].forEach(function (ms) {
        setTimeout(function () {
          reportEmbeddedOutline().catch(function () { /* non-fatal */ });
          reportSpocExamStatuses().catch(function () { /* non-fatal */ });
        }, ms);
      });
    });

    console.log('[MOOC Reminder] Content script initialized');
  }

  // ─── Page-hook Data Check ───────────────────────────────

  async function checkPageHookData() {
    // 从 DOM bridge 读取 xhr-hook 拦截到的页面 API 响应
    // content script 不能直接读 page window 变量，通过 DOM 属性传值
    for (var retry = 0; retry < 20; retry++) {
      await sleep(500);
      try {
        var container = document.getElementById('mooc-hook-data');
        if (container) {
          var raw = container.getAttribute('data-items');
          if (raw) {
            var items = JSON.parse(raw);
            console.log('[MOOC Reminder] Page hook captured', items.length, 'API response(s)');
            var pageMeta = parseCourseUrl(window.location.href);
            var processed = false;
            for (var i = 0; i < items.length; i++) {
              var entry = items[i];
              if (entry && entry.resp && entry.resp.length > 5000) {
                // 仅处理 tid 与当前页面 URL termId 匹配的数据
                // 避免把其他课程（如 SPOC）的响应错误归属到当前页面 courseId
                var urlTid = pageMeta.termId;
                var entryTid = entry.tid;
                var realTid = document.documentElement.getAttribute('data-mooc-real-termid');

                // SPOC 专属：xhr-hook 从请求体捕获的是假 termId（与 urlTid 相同），
                // 但真实 termId 已知。跳过钩子数据，让 batchApiFetch 用正确 termId 处理。
                if (realTid && realTid !== urlTid && entryTid === urlTid) {
                  console.log('[MOOC Reminder] SPOC: 跳过钩子数据假 tid=' + entryTid + '，等待 batchApiFetch 用真实 tid=' + realTid + ' 处理');
                  continue;
                }

                if (entryTid !== urlTid && entryTid !== realTid && entryTid !== 'unknown') {
                  console.log('[MOOC Reminder] Skipping hook entry tid=' + entryTid + ' (page tid=' + urlTid + '), will be handled by batchApiFetch');
                  continue;
                }
                console.log('[MOOC Reminder] Processing page-hook data, len:', entry.resp.length, 'tid:', entryTid);
                try {
                  // SPOC: 优先用 realTid，避免假 termId 构造出错误的 UID
                  var sendTid = (realTid && realTid !== urlTid) ? realTid : (entryTid || pageMeta.termId);
                  var swResp = await chrome.runtime.sendMessage({
                    type: 'COURSE_API_DATA',
                    course: { courseId: pageMeta.courseId, termId: sendTid, courseName: '', schoolName: '', courseType: pageMeta.isSpoc ? 'spoc' : 'mooc', pageUrl: window.location.href },
                    rawData: entry.resp,
                    userId: readPageUserId()
                  });
                  console.log('[MOOC Reminder] Page-hook COURSE_API_DATA response:', JSON.stringify(swResp));
                  processed = true;
                } catch(e) { console.debug('[MOOC Reminder] Page-hook send failed:', e.message); }
              }
            }
            // 完成后删除 DOM bridge 避免重复处理
            container.remove();
            if (processed) break;
          }
        }
      } catch(e) { console.debug('[MOOC Reminder] checkPageHookData error:', e.message); }
    }
  }

  // ─── Batch API Fetch (page-context) ─────────────────────
  // 在 icourse163.org 同源执行 XHR，浏览器自动附带 cookies + CSRF

  async function batchApiFetch(courses) {
    console.log('[MOOC Reminder] batchApiFetch called, courses:', courses.length);
    if (!Array.isArray(courses)) courses = [];

    // 始终加上当前页面的课程（防止 storage 无记录时 courses 为空）
    var pageMeta = parseCourseUrl(window.location.href);
    if (pageMeta && pageMeta.courseId && pageMeta.termId) {
      var hasCurrent = courses.some(function(c){ return c.courseId === pageMeta.courseId; });
      if (!hasCurrent) {
        var pageName = readCourseName();
        courses.push({ courseId: pageMeta.courseId, termId: pageMeta.termId, courseName: pageName, schoolName: '' });
      }
    }
    if (courses.length === 0) return [];

    // 读取 CSRF cookie（HttpOnly → chrome.cookies.get()）
    var csrf = '';
    try {
      var cookieObj = await chrome.cookies.get({ name: 'NTESSTUDYSI', url: 'https://www.icourse163.org/' });
      if (cookieObj && cookieObj.value) {
        csrf = cookieObj.value;
      } else {
        var m = document.cookie.match(/NTESSTUDYSI=([a-z0-9]+);?/i);
        csrf = m ? m[1] : '';
      }
    } catch(e) {
      try {
        var m2 = document.cookie.match(/NTESSTUDYSI=([a-z0-9]+);?/i);
        csrf = m2 ? m2[1] : '';
      } catch(e2) {}
    }
    if (!csrf) {
      console.log('[MOOC Reminder] No NTESSTUDYSI cookie found (tried chrome.cookies + document.cookie), cannot do API fetches');
      return [];
    }

    // Promise-based XHR helper
    function xhrFetch(url, contentType, body) {
      return new Promise(function(resolve, reject) {
        var x = new XMLHttpRequest();
        x.open('POST', url, true);
        if (contentType) x.setRequestHeader('Content-Type', contentType);
        x.onload = function() { resolve(x.responseText); };
        x.onerror = function() { reject(new Error('XHR failed')); };
        x.send(body);
      });
    }

    var results = [];
    var isSpocPage = pageMeta && pageMeta.isSpoc;
    var csrfKey = encodeURIComponent(csrf);

    // 新版 SPOC 考试卡（期中考试等）的「有效提交次数」来自
    // getNewExamList.rpc，不在 getLastLearnedMocTermDto 里。批量刷新时顺带取
    // 回来交给 SW 合并，重新导入/没打开考试页也能恢复状态。
    async function fetchNewExamList(courseTermId) {
      var url = 'https://www.icourse163.org/web/j/courseBean.getNewExamList.rpc?csrfKey=' + csrfKey;
      var tidNum = parseInt(courseTermId, 10);
      var payloads = [
        ['application/json;charset=UTF-8', JSON.stringify({ termId: isNaN(tidNum) ? courseTermId : tidNum })],
        ['application/x-www-form-urlencoded;charset=UTF-8', 'termId=' + encodeURIComponent(courseTermId)]
      ];
      for (var p = 0; p < payloads.length; p++) {
        try {
          var txt = await xhrFetch(url, payloads[p][0], payloads[p][1]);
          if (!txt || txt.length < 20) continue;
          var parsed = JSON.parse(txt);
          if (parsed && !parsed.code && Array.isArray(parsed.result) && parsed.result.length > 0) return txt;
        } catch (e) { /* try the next content type */ }
      }
      return '';
    }

    for (var i = 0; i < courses.length; i++) {
      var c = courses[i];
      if (!c || !c.termId) continue;

      // 标记当前页面是否是 SPOC 学习页面且匹配本课程
      var isCurrentSpocPage = isSpocPage && c.courseId === pageMeta.courseId;
      var courseIsSpoc = (c.courseType === 'spoc') || isCurrentSpocPage;

      // ═══ SPOC: 不再用 DOM 属性覆盖 termId ═══
      // SW 的 buildApiCourseList 现在对 SPOC 课程**每个 term 各发一条**（路由 term =
      // 老师新增内容，activeTermId = 源课程内容，见 CLAUDE.md 不变量 14），所以这里的
      // 列表就是权威的。以前把路由 term 替换成 DOM 的真实 term，会让「老师内容」那一半
      // 永远抓不到 —— 那正是 2026-09 修复过的问题，别再把它改回来。
      // DOM 属性的职责只剩「在 init() 里把 activeTermId 持久化」（COURSE_UPDATE）。
      if (courseIsSpoc && !isCurrentSpocPage) {
        // 在非本页面处理 SPOC 课程——termId 来自 SW 的 activeTermId
        console.debug('[MOOC Reminder] SPOC: cross-page handling', c.courseId, 'termId=' + c.termId);
      }

      try {
        var text = null;
        var tid2 = encodeURIComponent(c.termId);

        // 0) getLastLearnedMocTermDto JSON（SPOC + MOOC 首选）
        for (var retry = 0; retry < 2; retry++) {
          if (text && text.length > 2000) break;
          try {
            text = await xhrFetch(
              'https://www.icourse163.org/web/j/courseBean.getLastLearnedMocTermDto.rpc?csrfKey=' + csrfKey,
              'application/json;charset=UTF-8',
              JSON.stringify({ termId: parseInt(c.termId, 10) }));
            if (text.length < 2000) text = null;
          } catch(eRetry) { text = null; }
          if (!text && retry === 0) await sleep(500);
        }

        // 1) getMocTermDto.rpc + gatewayType=3（MOOC fallback）
        if (!text) { try {
          text = await xhrFetch(
            'https://www.icourse163.org/web/j/courseBean.getMocTermDto.rpc?csrfKey=' + csrfKey,
            'application/x-www-form-urlencoded;charset=UTF-8',
            'termId=' + tid2 + '&gatewayType=3');
          if (text.length < 100 || /"code":-/.test(text)) text = null;
        } catch(e1) { text = null; }}

        // 2) getMocTermDto.rpc 不带 gatewayType
        if (!text) { try {
          text = await xhrFetch(
            'https://www.icourse163.org/web/j/courseBean.getMocTermDto.rpc?csrfKey=' + csrfKey,
            'application/x-www-form-urlencoded;charset=UTF-8',
            'termId=' + tid2);
          if (text.length < 100 || /"code":-/.test(text)) text = null;
        } catch(e2) { text = null; }}

        // 3) DWR endpoint
        if (!text) { try {
          text = await xhrFetch(
            'https://www.icourse163.org/dwr/call/plaincall/CourseBean.getMocTermDto.dwr',
            'text/plain;charset=UTF-8',
            ['callCount=1', 'scriptSessionId=', 'httpSessionId=', 'c0-scriptName=CourseBean', 'c0-methodName=getMocTermDto', 'c0-id=0', 'c0-param0=number:' + tid2, 'c0-param1=boolean:true', 'batchId=0'].join('\n'));
          if (text.length < 100 || /exception|forbidden|非法跨域/i.test(text)) text = null;
        } catch(e3) { text = null; }}

        // 4) getMocTermDto.rpc + courseId（SPOC fallback）
        if (!text && courseIsSpoc) { try {
          text = await xhrFetch(
            'https://www.icourse163.org/web/j/courseBean.getMocTermDto.rpc?csrfKey=' + csrfKey,
            'application/x-www-form-urlencoded;charset=UTF-8',
            'termId=' + tid2 + '&courseId=' + encodeURIComponent(c.courseId || ''));
          if (text.length < 100 || /"code":-/.test(text)) text = null;
        } catch(e4) { text = null; }}

        // 5) getMocTermDto.rpc + JSON body
        if (!text) { try {
          text = await xhrFetch(
            'https://www.icourse163.org/web/j/courseBean.getMocTermDto.rpc?csrfKey=' + csrfKey,
            'application/json;charset=UTF-8',
            JSON.stringify({ termId: parseInt(c.termId, 10) }));
          if (text.length < 100 || /"code":-/.test(text)) text = null;
        } catch(e5) { text = null; }}

        // 6) 兜底: getLastLearnedMocTermDto.rpc (JSON)
        if (!text) { try {
          text = await xhrFetch(
            'https://www.icourse163.org/web/j/courseBean.getLastLearnedMocTermDto.rpc?csrfKey=' + csrfKey,
            'application/json;charset=UTF-8',
            JSON.stringify({ termId: parseInt(c.termId, 10) }));
        } catch(e6) { text = null; }}

        if (!text || text.length < 50) { console.debug('[MOOC Reminder] API empty/failed for', c.courseId, '(type:', c.courseType || 'unknown', ') textLen:', text ? text.length : 0); continue; }

        // 诊断：itemCount=0 时先看数据结构（首次或 SPOC 课程）
        if (c.courseType === 'spoc') {
          try { var _d = JSON.parse(text); var r = _d && _d.result; var mDto = r && r.mocTermDto; var chs = mDto && mDto.chapters; console.log('[MOOC Reminder] SPOC:', c.courseId, 'ch=' + (chs ? chs.length : 0), 'len=' + text.length); if (chs) { var hw=0, qz=0, ex=0, le=0; for (var ci=0;ci<chs.length;ci++){var ch=chs[ci];hw+=(ch.homeworks&&ch.homeworks.length)||0;qz+=(ch.quizs&&ch.quizs.length)||0;ex+=(ch.exam?1:0);le+=(ch.lessons&&ch.lessons.length)||0;} console.log('[MOOC Reminder] SPOC totals: hw='+hw+' qz='+qz+' ex='+ex+' le='+le); for (ci=0;ci<chs.length;ci++){if (chs[ci].quizs && chs[ci].quizs.length>0) { var q0=chs[ci].quizs[0]; console.log('[MOOC Reminder] quiz0 keys:', Object.keys(q0)); if (q0.test) console.log('[MOOC Reminder] quiz0.test keys:', Object.keys(q0.test)); console.log('[MOOC Reminder] quiz0 name:', q0.name); break; } } } } catch(e) {}
        }

        var newExamRawData = '';
        if (courseIsSpoc) {
          newExamRawData = await fetchNewExamList(c.termId);
        }
        results.push({
          course: { courseId: c.courseId, termId: c.termId, courseName: c.courseName || '', schoolName: c.schoolName || '', courseType: c.courseType || '' },
          rawData: text,
          ...(newExamRawData ? { newExamRawData: newExamRawData } : {})
        });
      } catch(e) {
        console.debug('[MOOC Reminder] API fetch error for', c.courseId, e.message);
      }
    }

    // 逐个发送 COURSE_API_DATA 给 SW 处理
    for (var j = 0; j < results.length; j++) {
      try {
        var swResp = await chrome.runtime.sendMessage({
          type: 'COURSE_API_DATA',
          course: results[j].course,
          rawData: results[j].rawData,
          ...(results[j].newExamRawData ? { newExamRawData: results[j].newExamRawData } : {}),
          userId: readPageUserId()
        });
        console.log('[MOOC Reminder] COURSE_API_DATA response for', results[j].course.courseId, ':', JSON.stringify(swResp));
      } catch { console.debug('[MOOC Reminder] COURSE_API_DATA send failed for', results[j].course.courseId); }
    }
    console.log('[MOOC Reminder] Batch API fetch done:', results.length, 'courses fetched');
    return results;
  }

  // ─── Boot ───────────────────────────────────────────────

  init().catch(err => {
    console.error('[MOOC Reminder] Initialization failed:', err);
  });
})();
