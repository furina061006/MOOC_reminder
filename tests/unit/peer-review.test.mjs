import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseUserIdFromCookie,
  parseUserIdFromHtml,
  pickPeerReviewItems,
  buildEvaluateDwrBody,
  parseEvaluateStatusResponse,
  isPeerReviewCompleted,
  applyPeerReviewStatuses
} from '../../src/shared/peer-review.js';

const REAL_RESPONSE =
  "//#DWR-INSERT\n//#DWR-REPLY\ndwr.engine._remoteHandleCallback('1','0'," +
  '{evaluateEnd:1791819000000,evaluateStart:1790636400000,evaluatorId:1000000001,' +
  'stepEvaluated:true,stepSelfEvaluated:true,stepSubmitted:true,stepTrained:false,' +
  'testEnd:1790609400000,testId:1258594885,testStart:1789858839384});\n';

test('parseUserIdFromCookie 从 NETEASE_WDA_UID 取用户 id', () => {
  const cookie = 'a=1; NETEASE_WDA_UID=1000000001#|#1757336354453; b=2';
  assert.equal(parseUserIdFromCookie(cookie), '1000000001');
  assert.equal(parseUserIdFromCookie('1000000001#|#1757336354453'), '1000000001');
});

test('parseUserIdFromCookie 缺失/畸形 Cookie 返回空串', () => {
  assert.equal(parseUserIdFromCookie('a=1; b=2'), '');
  assert.equal(parseUserIdFromCookie('NETEASE_WDA_UID=#|#123'), '');
  assert.equal(parseUserIdFromCookie(''), '');
  assert.equal(parseUserIdFromCookie(null), '');
});

test('parseUserIdFromHtml 兼容旧版 window.webUser 内嵌', () => {
  const html =
    'ow.serverTime = 1794416497800; window.webUser = { rightsTime: "-1", ' +
    'lastRightsTime: "-1", id:"1000000001", nickName:"测试", roles:[ ] };';
  assert.equal(parseUserIdFromHtml(html), '1000000001');
});

test('parseUserIdFromHtml 兼容新版 business-runtime-globals JSON', () => {
  const html =
    '<script id="business-runtime-globals">(() => { const s = ' +
    '{"webUser":{"id":"1000000001","userId":"1000000001","name":"测试"}}; })();</script>';
  assert.equal(parseUserIdFromHtml(html), '1000000001');
});

test('parseUserIdFromHtml 兼容新学习页只有个人中心链接', () => {
  const html =
    '<a href="https://www.icourse163.org/home.htm?userId=1000000001#/home/course">个人中心</a>';
  assert.equal(parseUserIdFromHtml(html), '1000000001');
});

test('parseUserIdFromHtml 兼容只有 userId JSON 的新页面', () => {
  assert.equal(parseUserIdFromHtml('<script>{"userId":"1000000001"}</script>'), '1000000001');
});

test('parseUserIdFromHtml 无 webUser 或无 id 时返回空串', () => {
  assert.equal(parseUserIdFromHtml('<html>普通页面</html>'), '');
  assert.equal(parseUserIdFromHtml('window.webUser = { nickName:"测试" };'), '');
  assert.equal(parseUserIdFromHtml(''), '');
  assert.equal(parseUserIdFromHtml(null), '');
});

test('pickPeerReviewItems 只留可查询且未出成绩的互评作业', () => {
  const base = {
    type: 'homework', enableEvaluation: true,
    usedTryCount: 1, scorePubStatus: 0, testId: 'a'
  };
  const items = [
    base,
    { ...base, testId: 'b', type: 'quiz' },
    { ...base, testId: 'd', enableEvaluation: false },
    { ...base, testId: 'e', usedTryCount: 0 },
    { ...base, testId: 'f', scorePubStatus: 2 },
    { ...base, testId: '' }
  ];
  assert.deepEqual(pickPeerReviewItems(items).map((i) => i.testId), ['a']);
});

test('buildEvaluateDwrBody 构造标准 DWR 报文且必带 batchId', () => {
  const body = buildEvaluateDwrBody('1258594885', '1000000001');
  assert.match(body, /c0-scriptName=MocEvaluateBean/);
  assert.match(body, /c0-methodName=getEvaluateStatus/);
  assert.match(body, /c0-param0=NUMBER:1258594885/);
  assert.match(body, /c0-param1=NUMBER:1000000001/);
  assert.match(body, /^batchId=\d+$/m);
});

test('parseEvaluateStatusResponse 解析真实 DWR 回调文本', () => {
  assert.deepEqual(parseEvaluateStatusResponse(REAL_RESPONSE), {
    stepSubmitted: true,
    stepTrained: false,
    stepEvaluated: true,
    stepSelfEvaluated: true
  });
});

test('parseEvaluateStatusResponse 异常回调/缺字段/乱文本返回 null', () => {
  const exceptionResp =
    "dwr.engine._remoteHandleException('1','0',{ name:'java.lang.Exception' });";
  assert.equal(parseEvaluateStatusResponse(exceptionResp), null);
  assert.equal(
    parseEvaluateStatusResponse("dwr.engine._remoteHandleCallback('1','0',{stepEvaluated:true});"),
    null
  );
  assert.equal(parseEvaluateStatusResponse('not-dwr'), null);
  assert.equal(parseEvaluateStatusResponse(''), null);
});

test('isPeerReviewCompleted 要求互评与自评都完成', () => {
  assert.equal(isPeerReviewCompleted({ stepEvaluated: true, stepSelfEvaluated: true }), true);
  assert.equal(isPeerReviewCompleted({ stepEvaluated: true, stepSelfEvaluated: false }), false);
  assert.equal(isPeerReviewCompleted({ stepEvaluated: false, stepSelfEvaluated: true }), false);
  assert.equal(isPeerReviewCompleted(null), false);
});

test('applyPeerReviewStatuses 仅对已有状态标记完成，未知条目不抑制提醒', () => {
  const items = [
    {
      uid: 'a', testId: 'A', type: 'homework', hwPhase: 'peerreview',
      status: 'unfinished', checkedOff: false, autoDetectedCompleted: false,
      completionReason: null, apiCompleted: false
    },
    {
      uid: 'b', testId: 'B', type: 'homework', hwPhase: 'peerreview',
      status: 'unfinished', checkedOff: false, autoDetectedCompleted: false,
      completionReason: null, apiCompleted: false
    },
    {
      uid: 'c', testId: 'C', type: 'homework', hwPhase: 'peerreview',
      status: 'unfinished', checkedOff: false, autoDetectedCompleted: false,
      completionReason: null, apiCompleted: false
    }
  ];
  const stats = applyPeerReviewStatuses(items, {
    A: { stepSubmitted: true, stepTrained: false, stepEvaluated: true, stepSelfEvaluated: true },
    B: { stepSubmitted: true, stepTrained: false, stepEvaluated: true, stepSelfEvaluated: false }
  });

  assert.deepEqual(stats, { queried: 2, completed: 1 });
  assert.equal(items[0].peerReviewDone, true);
  assert.equal(items[0].status, 'completed');
  assert.equal(items[0].checkedOff, true);
  assert.equal(items[0].autoDetectedCompleted, true);
  assert.equal(items[0].completionReason, 'auto');
  assert.equal(items[0].apiCompleted, false, '互评完成不冒充 API 完成标记');

  assert.equal(items[1].peerReviewDone, false);
  assert.equal(items[1].checkedOff, false);
  assert.equal(items[1].autoDetectedCompleted, false);

  assert.equal(items[2].peerReviewDone, undefined);
  assert.equal(items[2].checkedOff, false);
});
