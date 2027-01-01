/**
 * 互评完成状态检测（纯函数，可单测）。
 *
 * mocTermDto 只有互评窗口字段，不包含「用户本人是否完成互评」。互评完成状态
 * 来自作业详情页使用的 DWR 接口：
 *
 *   POST https://www.icourse163.org/dwr/call/plaincall/MocEvaluateBean.getEvaluateStatus.dwr
 *   Content-Type: text/plain; charset=UTF-8
 *   body: c0-param0=NUMBER:<testId>, c0-param1=NUMBER:<userId>, batchId=1 …
 *
 * 返回 DWR 回调文本，含 stepSubmitted / stepTrained / stepEvaluated /
 * stepSelfEvaluated。只有 stepEvaluated 与 stepSelfEvaluated 都为 true 才视为
 * 互评+自评完成；解析失败或缺字段一律返回 null，调用方按「未知」处理，绝不
 * 据此抑制提醒。
 */

import { ICOURSE_ORIGIN } from './icourse163-api.js';

export const NETEASE_UID_COOKIE = 'NETEASE_WDA_UID';
export const EVALUATE_DWR_URL =
  `${ICOURSE_ORIGIN}/dwr/call/plaincall/MocEvaluateBean.getEvaluateStatus.dwr`;

/**
 * 解析用户 id：接受完整 Cookie 串（`… NETEASE_WDA_UID=1000000001#|#…`）
 * 或 chrome.cookies.get 取到的单条值（`1000000001#|#…`）。
 */
export function parseUserIdFromCookie(cookie) {
  const text = String(cookie || '');
  const m = /NETEASE_WDA_UID=(\d+)/.exec(text) || /^\s*(\d+)/.exec(text);
  return m ? m[1] : '';
}

/**
 * 从课程页 HTML 解析用户 id（Cookie 缺失时的 fallback），兼容：
 *   旧版：window.webUser = { …, id:"1000000001", … }
 *   新版：<script id="business-runtime-globals">…"webUser":{"id":"1000000001",…}…
 * 取 webUser 对象起始位置后在一个窗口内找 id 字段，避免整页误匹配。
 */
export function parseUserIdFromHtml(html) {
  const text = String(html || '');
  const anchor = /webUser["']?\s*[:=]\s*\{/.exec(text);
  if (anchor) {
    const windowText = text.slice(anchor.index, anchor.index + 800);
    const m = /["{,]\s*"?id"?\s*[:=]\s*["'](\d{4,})["']/.exec(windowText);
    if (m) return m[1];
  }
  // New learn shell: the header still links the signed-in user's personal
  // center, but its inline webUser object may not be present in the fetched HTML.
  const homeLink = /home\.htm\?[^"'\s<>]*?\buserId=(\d{4,})/.exec(text);
  if (homeLink) return homeLink[1];
  const jsonUser = /["']userId["']\s*:\s*["']?(\d{4,})["']?/.exec(text);
  return jsonUser ? jsonUser[1] : '';
}

/**
 * 挑选需要查询互评状态的条目：启用互评、已提交、成绩未公布的作业。
 * 只按数据字段筛选，不依赖 hwPhase（阶段标签缺失时也不漏查）。
 */
export function pickPeerReviewItems(items) {
  return (items || []).filter(
    (item) =>
      item &&
      item.type === 'homework' &&
      item.enableEvaluation === true &&
      Number(item.usedTryCount) > 0 &&
      Number(item.scorePubStatus) !== 2 &&
      item.testId
  );
}

/** 构造 DWR 请求体；字段顺序与实测报文一致，batchId 缺失会被服务端拒绝。 */
export function buildEvaluateDwrBody(testId, userId, batchId = 1) {
  return [
    'callCount=1',
    'windowName=',
    'c0-scriptName=MocEvaluateBean',
    'c0-methodName=getEvaluateStatus',
    'c0-id=0',
    `c0-param0=NUMBER:${testId}`,
    `c0-param1=NUMBER:${userId}`,
    `batchId=${batchId}`,
    `page=${encodeURIComponent('/learn/')}`,
    'scriptSessionId=' + encodeURIComponent('${scriptSessionId}')
  ].join('\n');
}

/** 解析 DWR 回调文本；异常回调/缺关键字段返回 null。 */
export function parseEvaluateStatusResponse(text) {
  const t = String(text || '');
  if (/_remoteHandleException/.test(t)) return null;
  const m = /_remoteHandleCallback\('1','0',\{(.+)\}\)/.exec(t);
  if (!m) return null;
  const body = m[1];
  const flag = (name) => {
    const b = new RegExp(`${name}:(true|false)`).exec(body);
    return b ? b[1] === 'true' : null;
  };
  const status = {
    stepSubmitted: flag('stepSubmitted'),
    stepTrained: flag('stepTrained'),
    stepEvaluated: flag('stepEvaluated'),
    stepSelfEvaluated: flag('stepSelfEvaluated')
  };
  if (status.stepEvaluated == null || status.stepSelfEvaluated == null) return null;
  return status;
}

export function isPeerReviewCompleted(status) {
  return !!(status && status.stepEvaluated === true && status.stepSelfEvaluated === true);
}

/**
 * 把查询到的互评状态写回条目，并在互评+自评均完成时标记自动完成。
 * 没有查询结果的条目保持原样（未知状态不抑制提醒）。
 * @param {Array<object>} items
 * @param {Object<string, object>} statusByTestId
 * @returns {{queried: number, completed: number}}
 */
export function applyPeerReviewStatuses(items, statusByTestId) {
  let queried = 0;
  let completed = 0;
  for (const item of items || []) {
    if (!item || !item.testId) continue;
    const status = statusByTestId && statusByTestId[item.testId];
    if (!status) continue;
    queried++;
    const done = isPeerReviewCompleted(status);
    item.peerReviewDone = done;
    if (done) {
      completed++;
      item.status = 'completed';
      item.checkedOff = true;
      item.autoDetectedCompleted = true;
      item.completionReason = 'auto';
    }
  }
  return { queried, completed };
}
