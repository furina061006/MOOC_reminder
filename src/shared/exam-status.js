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
