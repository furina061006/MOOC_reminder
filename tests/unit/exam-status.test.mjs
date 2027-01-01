import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveExamSubmission } from '../../src/shared/exam-status.js';

test('a top-level submitted status does not override an unsubmitted part', () => {
  // Real /exams page snapshot (2027-01-01): top-level status was "submitted"
  // while the page rendered 「前往作答」 and the part said submitStatus:0,
  // usedTryCount:0. Trusting top-level status would hide a real reminder.
  assert.equal(resolveExamSubmission({
    status: 'submitted',
    parts: [{ submitStatus: 0, usedTryCount: 0 }]
  }), false);
});

test('a submitted part marks the exam submitted even without a score', () => {
  assert.equal(resolveExamSubmission({
    status: 'submitted',
    score: null,
    parts: [{ submitStatus: 2, usedTryCount: 0 }]
  }), true);
});

test('part submitStatus takes precedence over usedTryCount', () => {
  assert.equal(resolveExamSubmission({ parts: [{ submitStatus: 1, usedTryCount: 1 }] }), false);
  assert.equal(resolveExamSubmission({ parts: [{ submitStatus: 2, usedTryCount: 0 }] }), true);
});

test('usedTryCount is the fallback when submitStatus is absent', () => {
  assert.equal(resolveExamSubmission({ parts: [{ usedTryCount: 1 }] }), true);
  assert.equal(resolveExamSubmission({ parts: [{ usedTryCount: 0 }] }), false);
});

test('all parts must be submitted before the exam is complete', () => {
  assert.equal(resolveExamSubmission({
    parts: [{ submitStatus: 2 }, { submitStatus: 0 }]
  }), false);
  assert.equal(resolveExamSubmission({
    parts: [{ submitStatus: 2 }, { usedTryCount: 1 }]
  }), true);
});

test('missing part-level signals stay unknown', () => {
  assert.equal(resolveExamSubmission({ status: 'submitted', parts: [{ id: 1 }] }), null);
  assert.equal(resolveExamSubmission({ status: 'submitted' }), null);
  assert.equal(resolveExamSubmission({ parts: [] }), null);
  assert.equal(resolveExamSubmission(null), null);
});
