/**
 * Completion state for an exam from the 2026-10 learn shell's
 * `outline.exams[]` (React Flight data).
 *
 * The platform's own exam card JS decides whether one sub-paper is submitted in
 * this order:
 *   1. part.submitStatus != null  -> submitStatus >= 2 (0/null/1 = not submitted)
 *   2. else part.usedTryCount != null -> usedTryCount > 0
 *   3. else falls back to the exam-level status ('submitted' / 'scored')
 *
 * We deliberately do NOT use the top-level `status` fallback. On a real exam
 * page (2027-01-01, ordinary MOOC) the bootstrapped exam had
 * `status: "submitted"` while its objective part had `submitStatus: 0` and
 * `usedTryCount: 0`; the page itself rendered 「前往作答」. Marking that exam
 * complete would suppress a real reminder. Without part-level evidence the
 * result stays unknown (null) so the caller keeps 「手动确认」.
 *
 * Multiple parts are combined conservatively: every part must carry an explicit
 * signal and all of them must be submitted before the exam counts as done.
 * A partly-submitted exam still has something to do and must keep reminding.
 */
export function resolveExamSubmission(exam) {
  if (!exam || typeof exam !== 'object') return null;
  const parts = Array.isArray(exam.parts) ? exam.parts : [];
  if (parts.length === 0) return null;

  let allSubmitted = true;
  for (const part of parts) {
    if (!part || typeof part !== 'object') return null;
    let submitted;
    if (part.submitStatus != null) {
      submitted = Number(part.submitStatus) >= 2;
    } else if (part.usedTryCount != null) {
      submitted = Number(part.usedTryCount) > 0;
    } else {
      return null;
    }
    if (!submitted) allSubmitted = false;
  }
  return allSubmitted;
}

const LEGACY_HW_STATUS_SUBMITTED = 2;
const LEGACY_QUIZ_SUBMIT_VALID = 0;

function legacyTestSubmitted(test) {
  if (!test || typeof test !== 'object') return null;
  // Platform fixture: HW_STATUS_SUBMITTED === 2. Draft/unknown is not a
  // negative signal; it just leaves the decision to other evidence.
  if (Number(test.userSubmitStatus) !== LEGACY_HW_STATUS_SUBMITTED) return null;
  // The legacy objective-paper card only renders 「已成功提交/成绩」 when
  // userEffectStatus is not its QUIZ_SUBMIT_VALID sentinel; subjective papers
  // use userSubmitStatus alone. Match the platform's own positive display.
  const objective = test.objTotalScore != null || test.objTotalMark != null;
  if (objective && test.userEffectStatus != null &&
      Number(test.userEffectStatus) === LEGACY_QUIZ_SUBMIT_VALID) {
    return null;
  }
  return true;
}

/**
 * Legacy SPOC / source-term exams (大学物理「慕课期末考试」、模拟电子
 * 「模拟电子技术基础期末考试试卷」) carry submission state on the inner
 * `objectTest` / `subjectTest` DTO as `userSubmitStatus`. The legacy page
 * reads exactly that field to render 「答案已成功提交」. Only promote explicit
 * submitted evidence; everything else stays unknown so DOM can still fill it.
 */
export function resolveLegacyExamSubmission(exam) {
  if (!exam || typeof exam !== 'object') return null;
  const subTests = [exam.objectTest, exam.subjectTest]
    .filter(test => test && typeof test === 'object');
  if (subTests.length > 0) {
    for (const test of subTests) {
      if (legacyTestSubmitted(test) !== true) return null;
    }
    return true;
  }
  if (exam.userSubmitStatus != null) return legacyTestSubmitted(exam);
  if (exam.test && exam.test.userSubmitStatus != null) return legacyTestSubmitted(exam.test);
  return null;
}

/**
 * Parse the "有效提交次数" label on the new SPOC exam card. The card renders
 * the label and its value in separate elements, so callers pass the card's text:
 *
 *   有效提交次数：1/1   → 1
 *   有效提交次数：0/1   → 0
 *
 * Returns null when the label is absent or has no numeric value.
 */
export function parseSpocValidSubmissionCount(text) {
  const m = /有效提交次数\s*[:：]?\s*(\d+)/.exec(String(text || ''));
  return m ? Number(m[1]) : null;
}

/**
 * Classify a SPOC exam card's DOM evidence into submitted state.
 *
 * The exam list is server-rendered and exposes the only reliable status for
 * source-term exams whose DTO has no usedTryCount (e.g. 大学物理（二）):
 *
 *   <a class="...j-examBtn u-btn-disabled">进入考试</a>
 *   <div class="j-status">答案已成功提交！请耐心等待成绩公布</div>
 *
 * The 2026-10 redesigned cards drop .j-status in favour of an explicit
 * "有效提交次数：1/1" row plus a "查看答卷" link; a positive count is equally
 * authoritative (it exists only after a paper was submitted).
 *
 * Returns true/false when the DOM says so, null when there is no explicit
 * evidence (unknown must not be treated as completed).
 */
export function classifySpocExamStatus(statusText, buttonText, buttonDisabled, validSubmissionText) {
  const status = String(statusText || '').trim();
  const button = String(buttonText || '').trim();
  const validSubmissionCount = parseSpocValidSubmissionCount(validSubmissionText);

  if (/已成功提交|已提交|已完成|已批阅|已通过|已互评|查看成绩|查看分数|成绩已公布/.test(status)) {
    return true;
  }
  // Positive evidence wins over a stale negative status: an exam can retain an
  // old "未提交" label while still showing a valid submission row.
  if (validSubmissionCount != null && validSubmissionCount > 0) {
    return true;
  }
  if (/未提交|尚未提交|未参加|未完成|待提交|未开始|未开放|未作答|待完成/.test(status)) {
    return false;
  }
  if (/已成功提交|已提交|已完成|查看成绩|查看分数|成绩已公布/.test(button)) {
    return true;
  }
  if (/未提交|尚未提交|未开始|未开放/.test(button)) {
    return false;
  }
  if (validSubmissionCount != null) {
    return false;
  }
  // An enabled 进入考试/继续考试 means the paper can still be opened; a
  // disabled one alone is not enough to call it submitted.
  if (!buttonDisabled && /进入考试|继续考试/.test(button)) {
    return false;
  }
  return null;
}
