/**
 * icourse163.org web JSON-RPC helpers — request builders + tolerant parsers.
 *
 * These are PURE functions (no network, no chrome.*) so they are unit-tested
 * and reused. The background service worker inlines an equivalent copy — see
 * [[runtime-vs-shared-duplication]]; edit BOTH when changing behavior.
 *
 * Endpoint pattern (confirmed from public MOOC tooling):
 *   POST https://www.icourse163.org/web/j/{bean}.{method}.rpc?csrfKey={csrfKey}
 *   Content-Type: application/x-www-form-urlencoded;charset=UTF-8
 *   Session travels in cookies (fetch credentials:'include'); csrfKey === cookie NTESSTUDYSI.
 *
 * IMPORTANT: live field names can drift and cannot be verified offline. Every
 * parser here is defensive and the CALLER must treat any failure as "fall back
 * to DOM scraping" — never fatal. We use termId (taken from the canonical
 * /learn/{school-courseId}?tid={termId} URL) as the bridge key, and attach our
 * own canonical courseId to results, so API output dedups cleanly with the
 * DOM scraper regardless of icourse163's internal id scheme.
 */

import { resolveExamSubmission, resolveLegacyExamSubmission } from './exam-status.js';

export const ICOURSE_ORIGIN = 'https://www.icourse163.org';
export const CSRF_COOKIE_NAME = 'NTESSTUDYSI';

export const RPC_ENDPOINTS = {
  // Course outline for a term (chapters → lessons → units incl. quiz/homework/exam).
  termDto: 'web/j/courseBean.getMocTermDto.rpc'
};

export function rpcUrl(endpoint, csrfKey) {
  return `${ICOURSE_ORIGIN}/${endpoint}?csrfKey=${encodeURIComponent(csrfKey || '')}`;
}

function formBody(params) {
  return Object.keys(params)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k])}`)
    .join('&');
}

export function buildTermDtoRequest(csrfKey, termId) {
  return {
    url: rpcUrl(RPC_ENDPOINTS.termDto, csrfKey),
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body: formBody({ termId: String(termId || ''), gatewayType: 3 })
  };
}

/**
 * Parse a learn href into the canonical identity used everywhere else:
 * { schoolCourseId: "BIT-268001", termId: "1460270441" }.
 *
 * The course key is the segment right after `learn/`, which is why one pattern
 * covers every route the platform has served: /learn/{key} (legacy MOOC),
 * /mooc/learn/{key}(/{section}) (MOOC route since 2026-10) and /spoc/learn/{key}.
 * `isSpoc` stays a pure prefix test — only /spoc/learn/ is SPOC.
 * Returns null if the href isn't a learn link with a tid.
 */
export function parseLearnHref(href) {
  if (!href || typeof href !== 'string') return null;
  // Accept absolute or relative; only learn pages carry homework.
  const m = href.match(/\/(?:spoc\/)?learn\/([^/?#]+)/i);
  if (!m) return null;
  const schoolCourseId = decodeURIComponent(m[1]);
  // Must look like {school}-{id}; bare segments are nav noise.
  if (!/^[^-\s]+-[^-\s]+/.test(schoolCourseId)) return null;
  const tidMatch = href.match(/[?&]tid=(\d+)/);
  const termId = tidMatch ? tidMatch[1] : '';
  if (!termId) return null;
  // 内容详情链接不是课程链接：`#/learn/forumdetail?pid=…`（论坛帖）、`#/learn/forum?cid=…`
  // 等指向课程内部的某条内容，锚点文本一定是那条内容的名字。2026-09-23 真实 DOM：
  // 首页「最近发表」的 5 条帖子链接都带 ?tid=，被合并登记成 courseId=SPOC 大学物理、
  // 名字=「牛顿第二定律」（帖子标题）、类型=普通的幽灵课程。
  if (isContentDetailHref(href)) return null;
  const isSpoc = /\/spoc\/learn\//i.test(href);
  return { schoolCourseId, termId, isSpoc };
}

/** 链接指向课程内部的某条具体内容（帖子 / 条目详情），而不是课程本身。 */
export function isContentDetailHref(href) {
  const fragment = String(href || '').split('#')[1] || '';
  return /forum|detail/i.test(fragment);
}

/** Coerce a fetch body (string or object) into JSON, tolerating junk prefixes. */
export function coerceJson(input) {
  if (input == null) return null;
  if (typeof input === 'object') return input;
  if (typeof input !== 'string') return null;
  try {
    return JSON.parse(input);
  } catch {
    /* fall through to prefix-stripping */
  }
  const i = input.search(/[{[]/);
  if (i > 0) {
    try {
      return JSON.parse(input.slice(i));
    } catch {
      return null;
    }
  }
  return null;
}

const DEADLINE_FIELDS = [
  'deadline', 'endTime', 'submitEndTime', 'evaluationEndTime',
  'examEndTime', 'testEndTime', 'homeworkEndTime', 'jobDeadline', 'closeTime'
];
const SCORE_FIELDS = ['mark', 'score', 'studentScore', 'finalMark', 'userScore'];
const TOTAL_FIELDS = ['totalMark', 'totalScore', 'fullMark', 'allMark'];

function firstNumber(obj, fields) {
  for (const f of fields) {
    const v = obj[f];
    if (typeof v === 'number' && isFinite(v) && v > 0) return v;
    if (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v)) return parseFloat(v);
  }
  return null;
}

/**
 * Some assessment payloads (the 2026-10 new learn page especially) keep the
 * deadline inside `parts[]` (e.g. an exam's 客观题/主观题 sub-papers) instead of
 * on the assessment node itself. Read it explicitly rather than recursing into
 * `parts`: those sub-objects are metadata, not separate assessments.
 */
function firstPartNumber(node, fields) {
  if (!node || !Array.isArray(node.parts)) return null;
  for (const part of node.parts) {
    if (!part || typeof part !== 'object') continue;
    const v = firstNumber(part, fields);
    if (v != null) return v;
  }
  return null;
}

/**
 * The new learn page types exams as `taskType:'exam'` / `nodeType:'legacy-exam'`
 * / a real `examId`, and may leave `contentType` empty (or even reuse a content
 * type). Those are explicit type declarations, not a loosened keyword gate.
 */
function isExplicitExam(node) {
  if (!node || typeof node !== 'object') return false;
  const task = String(node.taskType || '').toLowerCase();
  if (task === 'exam') return true;
  const nodeType = String(node.nodeType || '').toLowerCase();
  if (nodeType === 'exam' || nodeType === 'legacy-exam') return true;
  const eid = node.examId;
  // 测验/内容节点的占位值是 -1 或 0；只认真实的正整数 exam id，避免把
  // 普通内容节点（字段缺失/字符串垃圾）当成考试。
  if (typeof eid === 'number' && eid > 0) return true;
  if (typeof eid === 'string' && /^\d+$/.test(eid) && eid !== '0') return true;
  return false;
}

/**
 * Platform id of an explicitly-declared exam, or '' when unknown.
 *
 * The same exam reaches us through two payloads: the term DTO's chapter-level
 * `exam` object (its `name` may be the full paper title) and the new learn
 * shell's `outline.exams[]` (usually just 「期末考试」). Their UIDs differ
 * because one carries a chapter/lesson context, so extraction must remember the
 * platform id and reconcile must treat equal ids as the same exam.
 */
function explicitExamId(node) {
  if (!node || typeof node !== 'object') return '';
  const raw = [node.examId, node.id, node.test && node.test.examId];
  for (const value of raw) {
    const id = String(value == null ? '' : value);
    if (/^\d+$/.test(id) && id !== '0') return id;
  }
  return '';
}

function pad(n) {
  return String(n).padStart(2, '0');
}

/**
 * Convert epoch milliseconds to a LOCAL-offset ISO string, matching exactly the
 * format the DOM scraper's formatISO produces (e.g. 2026-06-30T23:59:00+08:00),
 * so deadline strings line up and reconcile dedups API ↔ DOM items.
 */
export function msToLocalIso(ms) {
  const n = typeof ms === 'string' ? parseInt(ms, 10) : ms;
  if (typeof n !== 'number' || !isFinite(n) || n <= 0) return null;
  const d = new Date(n);
  if (isNaN(d.getTime())) return null;
  const tzOffset = -d.getTimezoneOffset();
  const sign = tzOffset >= 0 ? '+' : '-';
  const tzH = pad(Math.floor(Math.abs(tzOffset) / 60));
  const tzM = pad(Math.abs(tzOffset) % 60);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:00${sign}${tzH}:${tzM}`;
}

// ─── Phase Detection ───────────────────────────────────

/**
 * Detect homework evaluation phase (submit / peerreview / results).
 * 测验 (type:2) has no peer review; 作业 (type:3) does.
 */
export function detectPhase(node) {
  const nt = node.test || {};
  const t = String(node.type || nt.type || node.contentType || '');
  if (t !== '3') return null;
  const e = node.enableEvaluation != null ? node.enableEvaluation : nt.enableEvaluation;
  const es = node.evaluateStart != null ? node.evaluateStart : nt.evaluateStart;
  if (!e || es == null) return null;
  const pub = parseInt(node.scorePubStatus != null ? node.scorePubStatus : nt.scorePubStatus, 10) || 0;
  if (pub === 2) return 'results';
  if (pub === 1) {
    // scorePubStatus=1 表示平台标记了窗口关闭，但实际 evaluateEnd 可能未到
    // 只有 evaluateEnd 真正过了才当 results，否则按时间降级判断
    const now = Date.now();
    const start = parseInt(es, 10);
    const end = parseInt((node.evaluateScoreReleaseTime || nt.evaluateScoreReleaseTime) || (node.evaluateEnd || nt.evaluateEnd), 10);
    if (end && now >= end) return 'results';
    if (start && now < start) return 'submit';
    return 'peerreview';
  }
  const now = Date.now();
  const start = parseInt(es, 10);
  const end = parseInt((node.evaluateScoreReleaseTime || nt.evaluateScoreReleaseTime) || (node.evaluateEnd || nt.evaluateEnd), 10);
  if (start && now < start) return 'submit';
  if (end && now >= end) return 'results';
  return 'peerreview';
}

// ─── Completion Detection ──────────────────────────────

/**
 * Deep-check if a node or its nested children contain completion indicator text.
 */
export function hasCompletedText(node, depth) {
  if (!node || typeof node !== 'object' || (depth || 0) > 6) return false;
  const d = depth || 0;
  const pat = /已完成|已成功提交|已提交|已批阅|已通过|已互评|查看成绩|查看分数/i;
  for (const key of Object.keys(node)) {
    const v = node[key];
    if (typeof v === 'string' && pat.test(v)) return true;
    if (Array.isArray(v)) {
      for (const e of v) {
        if (e && typeof e === 'object' && hasCompletedText(e, d + 1)) return true;
      }
    } else if (v && typeof v === 'object' && hasCompletedText(v, d + 1)) {
      return true;
    }
  }
  return false;
}

// ─── Type Classification ───────────────────────────────

/**
 * Classify assessment type from API fields.
 * API type field: 2=测验, 3=作业, 6=考试
 * Name regex serves as fallback.
 */
export function classifyType(name, rawType) {
  const rt = rawType !== undefined ? String(rawType) : '';
  if (rt === '6' || rt === '2' || rt === '3') {
    if (rt === '6') return 'exam';
    if (rt === '2') return 'quiz';
    if (rt === '3') return 'homework';
  }
  const t = String(name || '');
  // "期末" prefixed test/exam are exams, not quizzes
  if (rt === '6' || /期末|考试|exam/i.test(t)) return 'exam';
  if (rt === '2' || /测验|quiz|测试/i.test(t)) return 'quiz';
  if (/讨论|discussion/i.test(t)) return 'discussion';
  return 'homework';
}

function isExamLikeNode(node) {
  if (!node || typeof node !== 'object') return false;
  const task = String(node.taskType || '').toLowerCase();
  const nodeType = String(node.nodeType || '').toLowerCase();
  return String(node.contentType || '') === '6' ||
    String(node.type || '') === '6' ||
    String((node.test && node.test.type) || '') === '6' ||
    task === 'exam' || nodeType === 'exam' || nodeType === 'legacy-exam' ||
    node.examId != null;
}

function mergeOneNewExam(node, newExam) {
  let merged = false;
  if (Array.isArray(node)) {
    for (const child of node) {
      if (mergeOneNewExam(child, newExam)) merged = true;
    }
    return merged;
  }
  if (!node || typeof node !== 'object') return false;

  let matches = false;
  if (isExamLikeNode(node)) {
    const newIds = [newExam.id, newExam.examId, newExam.chapterId]
      .filter(v => v != null && v !== '')
      .map(String);
    const nodeIds = [
      node.id, node.examId, node.chapterId,
      node.test && node.test.id, node.test && node.test.examId
    ].filter(v => v != null && v !== '').map(String);
    if (nodeIds.some(id => newIds.includes(id))) {
      matches = true;
    } else {
      const newName = String(newExam.name || '').trim();
      const nodeName = String(node.name || (node.test && node.test.name) || '').trim();
      if (newName && nodeName === newName) {
        const newChapter = newExam.chapterId != null ? String(newExam.chapterId) : '';
        const nodeChapter = node.chapterId != null ? String(node.chapterId) : '';
        if (!newChapter || !nodeChapter || newChapter === nodeChapter) matches = true;
      }
    }
  }
  if (matches) {
    // New SPOC exam cards derive completion from these exact fields. Do not
    // copy parts[] here: the term DTO is authoritative for part-level logic.
    // Keep a positive count monotonic: never let a lower value erase an
    // existing submitted signal.
    if (newExam.usedTryCount != null) {
      const incoming = Number(newExam.usedTryCount);
      const current = Number(node.usedTryCount);
      if (!Number.isFinite(current) || !Number.isFinite(incoming) || incoming >= current) {
        node.usedTryCount = newExam.usedTryCount;
      }
    }
    if (newExam.tryTime != null) node.tryTime = newExam.tryTime;
    merged = true;
  }

  for (const key of Object.keys(node)) {
    const value = node[key];
    if (value && typeof value === 'object') {
      if (mergeOneNewExam(value, newExam)) merged = true;
    }
  }
  return merged;
}

/**
 * Merge getNewExamList.rpc card data into the getLastLearnedMocTermDto payload.
 *
 * The 2026-10 SPOC new-exam card (期中考试) gets its 有效提交次数 from
 * getNewExamList.rpc, not from the term DTO; the term DTO still owns the item
 * identity. Matching the card's id/chapterId/name lets the normal extractor
 * see the real usedTryCount during a background refresh (e.g. after re-import)
 * without opening the exam page.
 */
export function mergeNewExamListIntoTermDto(dtoInput, newExamInput) {
  const dto = coerceJson(dtoInput);
  const payload = coerceJson(newExamInput);
  const list = payload && Array.isArray(payload.result) ? payload.result : [];
  const term = dto && dto.result && dto.result.mocTermDto;
  if (!dto || !term || list.length === 0) return dtoInput;
  let merged = false;
  for (const newExam of list) {
    if (newExam && mergeOneNewExam(term, newExam)) merged = true;
  }
  return merged ? dto : dtoInput;
}

// ─── Main Extraction ───────────────────────────────────

/**
 * Walk a getMocTermDto response and extract assessable items (quiz/homework/exam)
 * that carry a real signal — a deadline or a score — mirroring the DOM scraper's
 * "filter by signal" rule so we never mint deadline-less noise.
 *
 * @param {object|string} input  raw RPC response
 * @param {object} course        canonical course record { courseId, termId, courseName, schoolName, pageUrl }
 * @returns {Array<object>} homework-item-shaped objects ready for reconcile
 */
export function extractHomeworkFromTermDto(input, course) {
  const data = coerceJson(input);
  if (!data || !course) return [];
  const out = [];
  const seen = new Set();
  const seenExams = new Set();
  // Nodes that carry a name AND a signal but fail the type gate. They used to be
  // dropped in total silence, which made "this course's items are missing" almost
  // undiagnosable — the contentType that caused it was never reported anywhere.
  const nearMisses = [];
  let visited = 0;

  function looksLikeChapter(node) {
    return Array.isArray(node.lessons) || /chapter/i.test(node.type || '');
  }
  function looksLikeLesson(node) {
    return Array.isArray(node.units) || /lesson/i.test(node.type || '');
  }

  function visit(node, chapterId, lessonId) {
    if (!node || typeof node !== 'object' || visited > 5000) return;
    visited++;

    if (Array.isArray(node)) {
      for (const child of node) visit(child, chapterId, lessonId);
      return;
    }

    const name = node.name || node.title || node.unitName || '';
    // deadline/score 可能在 node.test 子对象中（SPOC 课程常见），也可能在
    // node.parts[] 里（2026-10 新版学习页的考试）。
    const deadlineMs = firstNumber(node, DEADLINE_FIELDS)
      || (node.test ? firstNumber(node.test, DEADLINE_FIELDS) : null)
      || firstPartNumber(node, DEADLINE_FIELDS);
    const score = firstNumber(node, SCORE_FIELDS)
      || (node.test ? firstNumber(node.test, SCORE_FIELDS) : null)
      || firstPartNumber(node, SCORE_FIELDS);
    const totalScore = firstNumber(node, TOTAL_FIELDS)
      || (node.test ? firstNumber(node.test, TOTAL_FIELDS) : null)
      || firstPartNumber(node, TOTAL_FIELDS);
    const hasSignal = deadlineMs != null || (score != null && totalScore != null);
    var ct = String(node.contentType || '');
    var ctIsAssessed = ct === '2' || ct === '3' || ct === '6';
    var explicitExam = isExplicitExam(node);
    var isExamNode = explicitExam || ct === '6'
      || String(node.type || '') === '6'
      || String((node.test && node.test.type) || '') === '6';
    var examId = isExamNode ? explicitExamId(node) : '';
    var isAssessed = typeof name === 'string' && name.trim() && hasSignal &&
        (ctIsAssessed || explicitExam || (!ct && /测验|作业|考试|测试|quiz|exam|homework|test/i.test(name)));
    if (isAssessed) {

      const homeworkId = String(
        node.id || node.jobId || node.quizId || node.testId || node.homeworkId || ''
      ) || ('h' + (out.length + 1));
      const uid = `${course.courseId}_tid${course.termId}_ch${chapterId || ''}_le${lessonId || ''}_hw${homeworkId}`;
      const examKey = examId ? `${course.courseId}_tid${course.termId}_exam${examId}` : '';

      // Same exam in two payload shapes (chapter.exam + outline.exams): keep one.
      if (!seen.has(uid) && !(examKey && seenExams.has(examKey))) {
        seen.add(uid);
        if (examKey) seenExams.add(examKey);

        // 互评中：用 evaluateEnd 代替原来的提交截止日期
        const phase = detectPhase(node);
        const nt2 = node.test || {};
        let phaseDeadline = deadlineMs;
        if (phase === 'peerreview') {
          const pe = parseInt(node.evaluateEnd || nt2.evaluateEnd, 10);
          if (pe > 0) phaseDeadline = pe;
        }
        const deadline = phaseDeadline != null ? msToLocalIso(phaseDeadline) : null;

        // 完成判定：有分数 OR 已提交（非互评中）OR 节点含完成文本
        const nType = explicitExam ? 6 : (parseInt(node.type || nt2.type || node.contentType, 10) || NaN);
        // 新版考试的 usedTryCount 在 parts[] 上；用 0 兜底，避免 NaN 被当成「已用次数」
        const usedTryCount = parseInt(node.usedTryCount || nt2.usedTryCount, 10)
          || (explicitExam ? parseInt(firstPartNumber(node, ['usedTryCount']), 10) : 0) || 0;
        const submitted = usedTryCount > 0 && (nType === 3 || nType === 6);
        const inPeerReview = phase === 'peerreview';
        // 新版普通课程考试：平台自己的卡片判定优先看每个子卷的
        // submitStatus / usedTryCount（不认顶层 status，见 exam-status.js）。
        let examSubmitted = isExamNode ? resolveExamSubmission(node) : null;
        // 旧版 SPOC 源课程的 inner test 用 userSubmitStatus 表示已提交；平台
        // 卡片也是读这个字段显示「答案已成功提交」。新版 parts[] 优先。
        if (isExamNode && examSubmitted == null) examSubmitted = resolveLegacyExamSubmission(node);
        const legacyDone = (score != null && totalScore != null && score > 0)
          || (submitted && !inPeerReview)
          || hasCompletedText(node, 0);
        // Old/SPOC exams without parts[] may still expose a reliable legacy
        // completion signal (usedTryCount/score/text). Only ever promote true;
        // false/unknown stays unset so DOM evidence can fill it in.
        if (isExamNode && examSubmitted == null && legacyDone) examSubmitted = true;
        const done = examSubmitted != null ? examSubmitted : legacyDone;
        const testId = nt2.id != null ? String(nt2.id) : (node.testId != null ? String(node.testId) : '');
        const enableEvaluation = node.enableEvaluation != null ? node.enableEvaluation : nt2.enableEvaluation;
        const scorePubStatus = parseInt(
          node.scorePubStatus != null ? node.scorePubStatus : nt2.scorePubStatus,
          10
        ) || 0;

        out.push({
          uid,
          courseId: course.courseId,
          termId: course.termId,
          chapterId: chapterId || '',
          lessonId: lessonId || '',
          homeworkId,
          ...(examId ? { examId } : {}),
          testId,
          title: name.trim(),
          type: classifyType(name, explicitExam ? '6' : (node.contentType || (nt2 && nt2.type) || null)),
          courseName: course.courseName || '',
          schoolName: course.schoolName || '',
          courseType: course.courseType || '',
          status: done ? 'completed' : 'unfinished',
          checkedOff: done,
          manuallyCheckedOff: false,
          autoDetectedCompleted: done,
          completionReason: done ? 'auto' : null,
          hwPhase: phase,
          ...(examSubmitted != null ? { examSubmitted } : {}),
          enableEvaluation: Boolean(enableEvaluation),
          usedTryCount,
          scorePubStatus,
          deadline,
          deadlineRaw: deadline ? '(API)' : null,
          score,
          totalScore,
          source: 'api',
          pageUrl: course.pageUrl || '',
          apiCompleted: done
        });
      }
    } else if (typeof name === 'string' && name.trim() && hasSignal) {
      // Name + signal but the type gate rejected it. Record why, capped so a
      // 200KB DTO cannot flood the console.
      if (nearMisses.length < 5) {
        nearMisses.push({
          name: String(name).trim().slice(0, 40),
          contentType: ct || null,
          type: node.type != null ? node.type : null,
          // read node.test directly — `nt2` is scoped inside the extracted branch
          testType: (node.test && node.test.type != null) ? node.test.type : null
        });
      } else if (nearMisses.length === 5) {
        nearMisses.push('…');
      }
    }

    // Recurse, threading the nearest chapter/lesson id for UID structure.
    const nextChapter = node.chapterId || (looksLikeChapter(node) ? node.id : chapterId);
    const nextLesson = node.lessonId || (looksLikeLesson(node) ? node.id : lessonId);
    for (const key of Object.keys(node)) {
      // `test` is this node's own metadata, not a child assessment — and it carries
      // its own `name`/`type`/`deadline`. Visiting it minted a SECOND item keyed by
      // test.id (verified 2026-09 on real DTOs: "第一章 测验" plus all three
      // Multisim quizs). Those only disappeared because the name-prefix dedup below
      // happens to collapse identical titles. Everything we need is read through
      // `node.test` explicitly, so skip the sub-tree.
      if (key === 'test') continue;
      // `parts` are sub-papers of an explicit exam; they are read through
      // firstPartNumber and must not become separate items.
      if (explicitExam && key === 'parts') continue;
      const v = node[key];
      if (v && typeof v === 'object') {
        visit(v, nextChapter, nextLesson);
      } else if (typeof v === 'string' && v.length > 50 && (v.charAt(0) === '{' || v.charAt(0) === '[')) {
        // 内嵌 JSON 字符串（如 jsonContent, outline 等字段可能存为 JSON 文本）
        const embedded = coerceJson(v);
        if (embedded && typeof embedded === 'object') visit(embedded, nextChapter, nextLesson);
      }
    }
  }

  visit(data, '', '');

  if (out.length === 0) {
    const topKeys = data ? Object.keys(data) : [];
    console.log('[MOOC Reminder] apiExtractHomework: top-level keys:', topKeys);
    const resultObj = data && data.result;
    if (resultObj && typeof resultObj === 'object') {
      console.log('[MOOC Reminder] apiExtractHomework: result keys:', Object.keys(resultObj));
      for (const rk in resultObj) {
        if (Object.prototype.hasOwnProperty.call(resultObj, rk) && typeof resultObj[rk] === 'object' && resultObj[rk] !== null) {
          console.log('[MOOC Reminder] result.' + rk + ' keys:', Object.keys(resultObj[rk]).slice(0, 15));
        }
      }
    }
  }

  // 去重：名字几乎相同且共前缀的噪音项（如 "期末测试题" vs "期末测试"）。
  //
  // 只能在**同一个 chapter + lesson 容器内**合并。2026-10 智慧慕课
  // （NEU-1002123005 高级语言程序设计）把八周的作业都叫「本周作业」、测验都叫
  // 「本周测验」：DTO 里 16 个节点全部带 deadline，纯名字比较把后七周整批删掉，
  // 界面只剩 3 条。跨章节的同名条目是不同的作业，不能当噪音。
  // 没有 chapterId 的节点不敢合并 —— 宁可留重复，也不丢真实条目。
  const byContainer = new Map();
  out.forEach((item) => {
    if (!item.chapterId) return;
    const key = item.chapterId + '|' + String(item.lessonId || '');
    if (!byContainer.has(key)) byContainer.set(key, []);
    byContainer.get(key).push(item);
  });
  const dropped = new Set();
  byContainer.forEach((group) => {
    if (group.length < 2) return;
    // 从短到长：长名字若是某个短名字的扩大版（差 ≤2 字），丢掉长的那个。
    const sorted = group.slice().sort((a, b) => a.title.length - b.title.length);
    for (let i = 1; i < sorted.length; i++) {
      const longer = sorted[i];
      if (dropped.has(longer)) continue;
      for (let j = 0; j < i; j++) {
        const shorter = sorted[j];
        if (dropped.has(shorter)) continue;
        if (shorter.title && longer.title.indexOf(shorter.title) === 0 &&
            longer.title.length - shorter.title.length <= 2) {
          dropped.add(longer);
          break;
        }
      }
    }
  });
  if (dropped.size > 0) {
    for (let i = out.length - 1; i >= 0; i--) {
      if (dropped.has(out[i])) out.splice(i, 1);
    }
  }

  if (nearMisses.length > 0) {
    // Deliberately actionable: when a course looks like it is missing items, this
    // line names the contentType the gate rejected. See CLAUDE.md「抓不到/抓不全条目」.
    console.log('[MOOC Reminder] extractHomeworkFromTermDto: ' + nearMisses.length +
      ' 个节点有名字+截止/分数但被类型门槛拦下（若某课程条目缺失，先看这里）:', JSON.stringify(nearMisses));
  }

  return out;
}
