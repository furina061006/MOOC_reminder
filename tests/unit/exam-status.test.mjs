import test from 'node:test';
import assert from 'node:assert/strict';

import {
  resolveExamSubmission,
  resolveLegacyExamSubmission,
  classifySpocExamStatus,
  parseSpocValidSubmissionCount
} from '../../src/shared/exam-status.js';

test('legacy SPOC exam userSubmitStatus=2 is submitted evidence', () => {
  assert.equal(resolveLegacyExamSubmission({ userSubmitStatus: 2 }), true);
  assert.equal(resolveLegacyExamSubmission({ userSubmitStatus: 1 }), null);
  assert.equal(resolveLegacyExamSubmission({ userSubmitStatus: 0 }), null);
});

test('legacy objective exam with userEffectStatus=0 is not promoted', () => {
  assert.equal(resolveLegacyExamSubmission({
    objTotalScore: 40,
    userSubmitStatus: 2,
    userEffectStatus: 0
  }), null);
  assert.equal(resolveLegacyExamSubmission({
    objTotalScore: 40,
    userSubmitStatus: 2,
    userEffectStatus: 10
  }), true);
  // 主观题只看 userSubmitStatus（平台主观题卡片的判定）。
  assert.equal(resolveLegacyExamSubmission({
    sbjTotalScore: 40,
    userSubmitStatus: 2,
    userEffectStatus: 0
  }), true);
});

test('legacy outer exam requires every sub-test to be submitted', () => {
  assert.equal(resolveLegacyExamSubmission({
    objectTest: { userSubmitStatus: 2, userEffectStatus: 10 },
    subjectTest: { userSubmitStatus: 2 }
  }), true);
  assert.equal(resolveLegacyExamSubmission({
    objectTest: { userSubmitStatus: 2, userEffectStatus: 10 },
    subjectTest: { userSubmitStatus: 1 }
  }), null);
});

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

test('SPOC exam DOM status recognizes a submitted paper', () => {
  // Real 大学物理（二）SPOC exam card: button is disabled and .j-status says
  // 答案已成功提交！请耐心等待成绩公布. The DTO has no usedTryCount for it.
  assert.equal(classifySpocExamStatus(
    '答案已成功提交！请耐心等待成绩公布',
    '进入考试',
    true
  ), true);
  assert.equal(classifySpocExamStatus('成绩已公布', '查看成绩', false), true);
});

test('SPOC exam DOM status recognizes an explicit unsubmitted state', () => {
  assert.equal(classifySpocExamStatus('尚未提交', '进入考试', false), false);
  assert.equal(classifySpocExamStatus('', '进入考试', false), false);
  assert.equal(classifySpocExamStatus('未开始', '进入考试', true), false);
});

test('SPOC new exam card counts as submitted when 有效提交次数 > 0', () => {
  // 2027-01-01 real 模拟电子技术基础 SPOC 期中考试 card: no .j-status, but
  // "有效提交次数：1/1" and a 查看答卷 link. The DTO still says usedTryCount:0.
  assert.equal(classifySpocExamStatus(
    '',
    '进入考试',
    false,
    '有效提交次数：1/1'
  ), true);
  assert.equal(classifySpocExamStatus('评分阶段', '进入考试', false, '有效提交次数：1/1'), true);
  // A positive count beats a stale negative status label.
  assert.equal(classifySpocExamStatus('未提交', '', false, '有效提交次数：1/1'), true);
});

test('SPOC new exam card with zero valid submissions is not submitted', () => {
  assert.equal(classifySpocExamStatus('', '进入考试', false, '有效提交次数：0/1'), false);
});

test('parseSpocValidSubmissionCount reads the used count only', () => {
  assert.equal(parseSpocValidSubmissionCount('有效提交次数：1/1'), 1);
  assert.equal(parseSpocValidSubmissionCount('有效提交次数: 0/1'), 0);
  assert.equal(parseSpocValidSubmissionCount('有效提交次数：2'), 2);
  assert.equal(parseSpocValidSubmissionCount('提交次数：1/1'), null);
  assert.equal(parseSpocValidSubmissionCount(''), null);
});

test('SPOC exam DOM status stays unknown without explicit evidence', () => {
  assert.equal(classifySpocExamStatus('', '进入考试', true), null);
  assert.equal(classifySpocExamStatus('', '', true), null);
  assert.equal(classifySpocExamStatus('请耐心等待成绩公布', '进入考试', true), null);
  assert.equal(classifySpocExamStatus('', '', false, '提交次数：1/1'), null);
});
