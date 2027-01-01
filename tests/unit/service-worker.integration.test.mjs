import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * Integration harness: import the REAL service worker module into Node with a
 * stubbed `chrome.*` surface, then drive its actual alarm handlers, message
 * handlers and notification-click listener. This covers the glue that pure
 * unit tests can't reach (badge tick → notify → storage write-back, snooze
 * interplay, PAGE_OPENED fan-out, digest retry).
 */

// ── chrome.* stub (must exist before the SW module is imported) ──────────

function makeChromeStub() {
  const storageData = new Map();
  const listeners = { onInstalled: [], onStartup: [], onMessage: [], onAlarm: [], onClicked: [], onRemoved: [] };
  const notificationsCreated = new Map();
  const tabCreateRequests = [];
  const tabsCreated = [];
  const tabsUpdated = [];
  const tabsRemoved = [];
  const tabMessages = [];
  const tabQueryCalls = [];
  const alarmsCreated = new Map();
  const badge = { text: null, color: null };
  const cookieGetCalls = [];
  let cookieGetResponder = async () => null;
  let tabsQueryResult = [];
  let tabMessageResponder = null;
  let tabUpdateResponder = null;

  const storage = {
    local: {
      async get(keys) {
        if (keys == null) {
          return Object.fromEntries(storageData);
        }
        if (typeof keys === 'string') {
          return storageData.has(keys) ? { [keys]: storageData.get(keys) } : {};
        }
        if (Array.isArray(keys)) {
          const out = {};
          for (const k of keys) if (storageData.has(k)) out[k] = storageData.get(k);
          return out;
        }
        const out = {};
        for (const k of Object.keys(keys)) out[k] = storageData.has(k) ? storageData.get(k) : keys[k];
        return out;
      },
      async set(obj) { for (const [k, v] of Object.entries(obj)) storageData.set(k, v); },
      async clear() { storageData.clear(); }
    }
  };

  globalThis.chrome = {
    storage,
    runtime: {
      onInstalled: { addListener: fn => listeners.onInstalled.push(fn) },
      onStartup: { addListener: fn => listeners.onStartup.push(fn) },
      onMessage: { addListener: fn => listeners.onMessage.push(fn) },
      getURL(path) { return 'chrome-extension://test/' + path; },
      getManifest() { return { version: '1.0.0' }; }
    },
    alarms: {
      onAlarm: { addListener: fn => listeners.onAlarm.push(fn) },
      async get(name) { return alarmsCreated.get(name) || null; },
      async clear(name) { return alarmsCreated.delete(name); },
      async create(name, info) { alarmsCreated.set(name, info); }
    },
    notifications: {
      onClicked: { addListener: fn => listeners.onClicked.push(fn) },
      async getPermissionLevel() { return 'granted'; },
      async create(id, opts) { notificationsCreated.set(id, opts); return id; },
      async clear(id) { return notificationsCreated.delete(id); }
    },
    action: {
      async setBadgeText(o) { badge.text = o.text; },
      async setBadgeBackgroundColor(o) { badge.color = o.color; }
    },
    tabs: {
      onRemoved: { addListener: fn => listeners.onRemoved.push(fn) },
      async query(filter) { tabQueryCalls.push(filter); return tabsQueryResult; },
      async create(o) {
        tabCreateRequests.push({ ...o });
        const tab = { id: 100 + tabsCreated.length, ...o };
        tabsCreated.push(tab);
        return tab;
      },
      async update(tabId, changes) {
        const tab = tabsCreated.find(entry => entry.id === tabId);
        if (tab) Object.assign(tab, changes);
        tabsUpdated.push({ tabId, changes });
        if (tabUpdateResponder) return await tabUpdateResponder(tabId, changes);
        return tab || { id: tabId, ...changes };
      },
      async remove(tabId) { tabsRemoved.push(tabId); },
      async sendMessage(tabId, msg) {
        tabMessages.push({ tabId, msg });
        if (tabMessageResponder) return await tabMessageResponder(tabId, msg);
        if (msg && msg.type === 'BATCH_API_FETCH') {
          storageData.set('last_sync', new Date().toISOString());
          return [{ courseId: 'stub-course' }];
        }
        return true;
      }
    },
    cookies: {
      async get(query) {
        cookieGetCalls.push(query);
        return await cookieGetResponder(query);
      }
    }
  };

  return {
    storageData, listeners, notificationsCreated, tabCreateRequests, tabsCreated, tabsUpdated, tabsRemoved, tabMessages, tabQueryCalls,
    alarmsCreated, badge, cookieGetCalls,
    setTabsQuery(tabs) { tabsQueryResult = tabs; },
    setTabMessageResponder(fn) { tabMessageResponder = fn; },
    setTabUpdateResponder(fn) { tabUpdateResponder = fn; },
    setCookieGetResponder(fn) { cookieGetResponder = fn; }
  };
}

const h = makeChromeStub();
const fireAlarm = name => h.listeners.onAlarm[0]({ name });
const fireClick = id => h.listeners.onClicked[0](id);

// The SW asks GitHub for a newer release on every badge-refresh tick, so tests
// must never reach the network. fetch fails by default — which the SW treats as
// "keep the last known answer" — and individual tests install a responder.
const fetchCalls = [];
let fetchResponder = async () => { throw new Error('offline (test stub)'); };
globalThis.fetch = async (url, options) => {
  fetchCalls.push({ url: String(url), options });
  return await fetchResponder(String(url), options);
};
function setFetchResponder(fn) { fetchResponder = fn; }
async function fireTabRemoved(tabId) {
  for (const listener of h.listeners.onRemoved) await listener(tabId, { isWindowClosing: false });
}
function sendMessage(msg, sender) {
  return new Promise(resolve => {
    h.listeners.onMessage[0](msg, sender || {}, resolve);
  });
}
function seedItem(overrides) {
  const base = {
    uid: 'C1_tid1_ch_le_hw1',
    courseId: 'C1', termId: '1',
    title: '第三周作业', courseName: '大学物理', type: 'homework',
    checkedOff: false, manuallyCheckedOff: false,
    deadline: new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString(), // 12h away → due_24h
    pageUrl: ''
  };
  const items = [Object.assign(base, overrides)];
  h.storageData.set('homework_items', items);
  return items[0];
}
function storedItems() { return h.storageData.get('homework_items') || []; }
function seedCourses(courses) { h.storageData.set('courses', courses); }
// Poll with a real delay: a scrape now asks every open page first and waits a short
// settle window before reading the course list, so a predicate that only becomes
// true a few hundred ms later must not give up after a handful of microtasks.
async function waitFor(predicate, attempts = 80) {
  for (let i = 0; i < attempts; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('Timed out waiting for expected test state');
}

// Import the real SW (module side effects register listeners on our stub)
await import('../../src/background/service-worker.js');

// ── tests ─────────────────────────────────────────────────────────────────

test('onInstalled registers alarms with the 12-hour defaults', async () => {
  await h.listeners.onInstalled[0]({ reason: 'install' });
  assert.ok(h.alarmsCreated.has('periodic-scrape'));
  assert.ok(h.alarmsCreated.has('badge-refresh'));
  assert.equal(h.alarmsCreated.get('periodic-scrape').periodInMinutes, 12 * 60);
  assert.equal(h.alarmsCreated.get('badge-refresh').periodInMinutes, 12 * 60);
});

test('badge tick fires a due notification once, then dedups', async () => {
  h.notificationsCreated.clear();
  seedItem({});

  await fireAlarm('badge-refresh');

  assert.equal(h.notificationsCreated.size, 1);
  const [id, opts] = [...h.notificationsCreated][0];
  assert.match(id, /due_24h$/);
  assert.equal(opts.title, 'MOOC 作业即将截止');
  assert.match(opts.message, /大学物理 · 第三周作业/);
  // level persisted to storage
  assert.equal(storedItems()[0].lastNotificationLevel, 'due_24h');
  assert.equal(h.badge.text, '1');

  // second tick: same level already delivered → no duplicate
  await fireAlarm('badge-refresh');
  assert.equal(h.notificationsCreated.size, 1);
});

test('concurrent badge ticks do not double-notify (in-flight guard)', async () => {
  h.notificationsCreated.clear();
  seedItem({ uid: 'C1_tid1_ch_le_hw9', lastNotificationLevel: null });

  await Promise.all([fireAlarm('badge-refresh'), fireAlarm('badge-refresh')]);

  assert.equal(h.notificationsCreated.size, 1);
  assert.equal(storedItems()[0].lastNotificationLevel, 'due_24h');
});

test('SNOOZE_ITEM clears the remembered level so it re-fires after expiry', async () => {
  h.notificationsCreated.clear();
  const item = seedItem({ uid: 'C1_tid1_ch_le_hw2', snoozedUntil: null });

  // already notified at this level, then user snoozes
  item.lastNotificationLevel = 'due_24h';
  h.storageData.set('homework_items', [item]);
  const res = await sendMessage({ type: 'SNOOZE_ITEM', homeworkUid: item.uid, hours: 24 });
  assert.equal(res.success, true);
  assert.equal(storedItems()[0].snoozedUntil != null, true);
  assert.equal(storedItems()[0].lastNotificationLevel, null); // ← the B1 fix

  // while snoozed: no notification
  await fireAlarm('badge-refresh');
  assert.equal(h.notificationsCreated.size, 0);

  // snooze expired (backdate it) → same level must fire again
  const items = storedItems();
  items[0].snoozedUntil = new Date(Date.now() - 60 * 1000).toISOString();
  h.storageData.set('homework_items', items);
  await fireAlarm('badge-refresh');
  assert.equal(h.notificationsCreated.size, 1);
});

test('notification click opens the reconstructed course URL (no pageUrl)', async () => {
  h.notificationsCreated.clear();
  h.tabsCreated.length = 0;
  seedItem({ uid: 'NEU-1474956162_tid1476504498_ch1_le2_hw5', courseId: 'NEU-1474956162', termId: '1476504498' });

  const id = `mooc-reminder:${encodeURIComponent('NEU-1474956162_tid1476504498_ch1_le2_hw5')}:due_24h`;
  await fireClick(id);

  assert.equal(h.tabsCreated.length, 1);
  assert.equal(
    h.tabsCreated[0].url,
    'https://www.icourse163.org/learn/NEU-1474956162?tid=1476504498#/learn/testlist'
  );
  // notification dismissed
  assert.equal(h.notificationsCreated.size, 0);
});

test('PAGE_OPENED fans BATCH_API_FETCH out to exactly one tab (most recent)', async () => {
  h.notificationsCreated.clear();
  seedItem({ uid: 'C1_tid1_ch_le_hw3', deadline: new Date(Date.now() + 100 * 3600 * 1000).toISOString() });
  seedCourses([{ courseId: 'C1', termId: '1', courseName: '大学物理', courseType: 'mooc' }]);
  h.tabMessages.length = 0;
  h.setTabsQuery([
    { id: 11, lastAccessed: 1000 },
    { id: 22, lastAccessed: 9000 } // more recently used
  ]);
  // stale last_sync so the event refresh is not throttled
  h.storageData.set('last_sync', new Date(Date.now() - 60 * 60 * 1000).toISOString());

  const res = await sendMessage({ type: 'PAGE_OPENED' });
  assert.equal(res.refreshTriggered, true);

  // wait for performPeriodicScrape (runs in background) to send the batch
  await new Promise(r => setTimeout(r, 1500));
  const batches = h.tabMessages.filter(t => t.msg.type === 'BATCH_API_FETCH');
  assert.equal(batches.length, 1);
  assert.equal(batches[0].tabId, 22); // the most recently accessed tab

  // fresh last_sync → throttled, no re-send
  h.tabMessages.length = 0;
  const res2 = await sendMessage({ type: 'PAGE_OPENED' });
  assert.equal(res2.refreshTriggered, false);
  await new Promise(r => setTimeout(r, 300));
  assert.equal(h.tabMessages.filter(t => t.msg.type === 'BATCH_API_FETCH').length, 0);
});

test('manual refresh creates one temporary proxy, waits for its PAGE_OPENED, then cleans it up', async () => {
  h.tabCreateRequests.length = 0;
  h.tabsCreated.length = 0;
  h.tabsUpdated.length = 0;
  h.tabsRemoved.length = 0;
  h.tabMessages.length = 0;
  h.alarmsCreated.delete('temporary-proxy-timeout');
  h.storageData.delete('temporary_proxy_job');
  h.storageData.set('scrape_status', { phase: 'unrelated-scrape-state' });
  h.storageData.set('last_sync', null);
  h.setTabsQuery([]);
  h.setTabMessageResponder(null);
  h.setTabUpdateResponder(null);
  seedCourses([
    { courseId: 'BIT-100', termId: '101', courseName: '普通课程', courseType: 'mooc', lastSeen: '2026-09-01T10:00:00.000Z' },
    { courseId: 'NEU-200', termId: '202', activeTermId: '303', courseName: 'SPOC 课程', courseType: 'spoc', lastSeen: '2026-09-01T09:00:00.000Z' }
  ]);

  const refresh = sendMessage({ type: 'TRIGGER_SCRAPE' });
  await waitFor(() => h.tabsCreated.length === 1 && !!h.storageData.get('temporary_proxy_job'));

  const temporaryTab = h.tabsCreated[0];
  const job = h.storageData.get('temporary_proxy_job');
  assert.equal(h.tabCreateRequests[0].url, 'about:blank');
  assert.equal(h.tabsUpdated[0].changes.url, 'https://www.icourse163.org/learn/BIT-100?tid=101#/learn/testlist');
  assert.equal(temporaryTab.active, false);
  assert.equal(temporaryTab.url, 'https://www.icourse163.org/learn/BIT-100?tid=101#/learn/testlist');
  assert.equal(job.tabId, temporaryTab.id);
  assert.equal(job.phase, 'waiting_ready');
  assert.ok(h.alarmsCreated.has('temporary-proxy-timeout'));

  // A user page must not claim the extension-created temporary job.
  await sendMessage({ type: 'PAGE_OPENED' }, { tab: { id: 999 } });
  assert.equal(h.tabMessages.filter(entry => entry.msg.type === 'BATCH_API_FETCH').length, 0);

  const pageOpened = await sendMessage({ type: 'PAGE_OPENED' }, { tab: { id: temporaryTab.id } });
  const result = await refresh;
  const batches = h.tabMessages.filter(entry => entry.msg.type === 'BATCH_API_FETCH');

  assert.equal(pageOpened.temporaryProxy, true);
  assert.equal(batches.length, 1);
  // NEU-200 is SPOC with distinct route (202) and active (303) terms, so the batch
  // carries one entry per term: the teacher's own additions live in the route term
  // while the source course lives in the active one. Fetching only 303 is the bug
  // that hid the 线上学习任务 group.
  assert.deepEqual(
    batches[0].msg.courses.map(course => [course.courseId, course.termId]),
    [['BIT-100', '101'], ['NEU-200', '303'], ['NEU-200', '202']]
  );
  assert.equal(result.success, true);
  assert.equal(result.temporaryProxy, true);
  assert.deepEqual(h.tabsRemoved, [temporaryTab.id]);
  assert.equal(h.storageData.get('temporary_proxy_job'), null);
  assert.deepEqual(h.storageData.get('scrape_status'), { phase: 'unrelated-scrape-state' });
  assert.equal(h.alarmsCreated.has('temporary-proxy-timeout'), false);
});

test('a PAGE_OPENED emitted during proxy navigation sees the persisted job', async () => {
  h.tabCreateRequests.length = 0;
  h.tabsCreated.length = 0;
  h.tabsUpdated.length = 0;
  h.tabsRemoved.length = 0;
  h.tabMessages.length = 0;
  h.alarmsCreated.delete('temporary-proxy-timeout');
  h.storageData.delete('temporary_proxy_job');
  h.setTabsQuery([]);
  h.setTabMessageResponder(null);
  seedCourses([{ courseId: 'BIT-FAST', termId: '707', courseName: '快速加载课程', courseType: 'mooc' }]);

  let earlyPageOpened;
  h.setTabUpdateResponder((tabId, changes) => {
    earlyPageOpened = sendMessage({ type: 'PAGE_OPENED' }, { tab: { id: tabId } });
    return { id: tabId, ...changes };
  });

  const refresh = sendMessage({ type: 'TRIGGER_SCRAPE' });
  await waitFor(() => !!earlyPageOpened);
  const pageResult = await earlyPageOpened;
  const result = await refresh;
  h.setTabUpdateResponder(null);

  assert.equal(h.tabCreateRequests[0].url, 'about:blank');
  assert.equal(pageResult.temporaryProxy, true);
  assert.equal(result.success, true);
  assert.equal(h.tabMessages.filter(entry => entry.msg.type === 'BATCH_API_FETCH').length, 1);
  assert.equal(h.alarmsCreated.has('temporary-proxy-timeout'), false);
});

test('a SPOC-only temporary proxy uses its route term ID and batches with activeTermId', async () => {
  h.tabCreateRequests.length = 0;
  h.tabsCreated.length = 0;
  h.tabsUpdated.length = 0;
  h.tabsRemoved.length = 0;
  h.tabMessages.length = 0;
  h.alarmsCreated.delete('temporary-proxy-timeout');
  h.storageData.delete('temporary_proxy_job');
  h.setTabsQuery([]);
  h.setTabMessageResponder(null);
  h.setTabUpdateResponder(null);
  seedCourses([{
    courseId: 'NEU-400',
    termId: '505',
    activeTermId: '606',
    courseName: '仅 SPOC 课程',
    courseType: 'spoc'
  }]);

  const refresh = sendMessage({ type: 'TRIGGER_SCRAPE' });
  await waitFor(() => h.tabsCreated.length === 1 && !!h.storageData.get('temporary_proxy_job'));
  const temporaryTab = h.tabsCreated[0];
  assert.equal(temporaryTab.url, 'https://www.icourse163.org/spoc/learn/NEU-400?tid=505#/learn/testlist');

  await sendMessage({ type: 'PAGE_OPENED' }, { tab: { id: temporaryTab.id } });
  await refresh;

  const batch = h.tabMessages.find(entry => entry.msg.type === 'BATCH_API_FETCH');
  assert.equal(batch.msg.courses[0].termId, '606');
  assert.deepEqual(h.tabsRemoved, [temporaryTab.id]);
});

test('manual refresh reuses an existing MOOC page without closing it', async () => {
  h.tabsCreated.length = 0;
  h.tabsRemoved.length = 0;
  h.tabMessages.length = 0;
  h.storageData.delete('temporary_proxy_job');
  h.setTabMessageResponder(null);
  seedCourses([{ courseId: 'BIT-300', termId: '404', courseName: '已有页面课程', courseType: 'mooc' }]);
  h.setTabsQuery([{ id: 55, lastAccessed: 9999 }]);

  const result = await sendMessage({ type: 'TRIGGER_SCRAPE' });

  assert.equal(result.success, true);
  assert.equal(result.temporaryProxy, false);
  assert.equal(h.tabsCreated.length, 0);
  assert.equal(h.tabsRemoved.length, 0);
  assert.equal(h.tabMessages.filter(entry => entry.msg.type === 'BATCH_API_FETCH').length, 1);
  assert.equal(h.tabMessages[0].tabId, 55);
});

test('a completion message finalizes a persisted fetching proxy job after worker revival', async () => {
  h.tabsRemoved.length = 0;
  h.alarmsCreated.set('temporary-proxy-timeout', { when: Date.now() + 60_000 });
  h.storageData.set('temporary_proxy_job', {
    kind: 'temporary-proxy',
    id: 'temporary-proxy-resume-test',
    tabId: 776,
    temporary: true,
    phase: 'fetching',
    source: 'periodic',
    courseId: 'BIT-776',
    proxyUrl: 'https://www.icourse163.org/learn/BIT-776?tid=776#/learn/testlist',
    createdAt: Date.now(),
    deadlineAt: Date.now() + 60_000,
    expectedCourseIds: ['BIT-776']
  });

  const result = await sendMessage(
    { type: 'TEMPORARY_PROXY_BATCH_COMPLETE', proxyJobId: 'temporary-proxy-resume-test', resultCount: 2 },
    { tab: { id: 776 } }
  );

  assert.equal(result.success, true);
  assert.deepEqual(h.tabsRemoved, [776]);
  assert.equal(h.storageData.get('temporary_proxy_job'), null);
  assert.equal(h.alarmsCreated.has('temporary-proxy-timeout'), false);
});

test('a completion message with no course data fails and cleans the persisted job', async () => {
  h.tabsRemoved.length = 0;
  h.alarmsCreated.set('temporary-proxy-timeout', { when: Date.now() + 60_000 });
  h.storageData.set('temporary_proxy_job', {
    kind: 'temporary-proxy',
    id: 'temporary-proxy-empty-result-test',
    tabId: 775,
    temporary: true,
    phase: 'fetching',
    source: 'manual',
    courseId: 'BIT-775',
    proxyUrl: 'https://www.icourse163.org/learn/BIT-775?tid=775#/learn/testlist',
    createdAt: Date.now(),
    deadlineAt: Date.now() + 60_000,
    expectedCourseIds: ['BIT-775']
  });

  const result = await sendMessage(
    { type: 'TEMPORARY_PROXY_BATCH_COMPLETE', proxyJobId: 'temporary-proxy-empty-result-test', resultCount: 0 },
    { tab: { id: 775 } }
  );

  assert.equal(result.success, false);
  assert.match(result.error, /no course data/);
  assert.deepEqual(h.tabsRemoved, [775]);
  assert.equal(h.storageData.get('temporary_proxy_job'), null);
});

test('temporary proxy timeout closes only the owned tab and clears its job', async () => {
  h.tabsRemoved.length = 0;
  h.alarmsCreated.set('temporary-proxy-timeout', { when: Date.now() + 60_000 });
  h.storageData.set('temporary_proxy_job', {
    kind: 'temporary-proxy',
    id: 'temporary-proxy-timeout-test',
    tabId: 777,
    temporary: true,
    phase: 'waiting_ready',
    source: 'periodic',
    courseId: 'BIT-777',
    createdAt: Date.now(),
    deadlineAt: Date.now() + 60_000,
    expectedCourseIds: ['BIT-777']
  });

  await fireAlarm('temporary-proxy-timeout');

  assert.deepEqual(h.tabsRemoved, [777]);
  assert.equal(h.storageData.get('temporary_proxy_job'), null);
  assert.equal(h.alarmsCreated.has('temporary-proxy-timeout'), false);
});

test('timeout wins deterministically over a late successful temporary batch response', async () => {
  h.tabsCreated.length = 0;
  h.tabsRemoved.length = 0;
  h.tabMessages.length = 0;
  h.alarmsCreated.delete('temporary-proxy-timeout');
  h.storageData.delete('temporary_proxy_job');
  h.setTabsQuery([]);
  h.setTabUpdateResponder(null);
  seedCourses([{ courseId: 'BIT-LATE', termId: '808', courseName: '延迟响应课程', courseType: 'mooc' }]);

  let resolveBatch;
  h.setTabMessageResponder((_tabId, _msg) => new Promise(resolve => { resolveBatch = resolve; }));
  const refresh = sendMessage({ type: 'TRIGGER_SCRAPE' });
  await waitFor(() => h.tabsCreated.length === 1 && !!h.storageData.get('temporary_proxy_job'));
  const tabId = h.tabsCreated[0].id;
  const pageOpened = sendMessage({ type: 'PAGE_OPENED' }, { tab: { id: tabId } });
  await waitFor(() => typeof resolveBatch === 'function');

  await fireAlarm('temporary-proxy-timeout');
  const refreshResult = await refresh;
  resolveBatch([]);
  await pageOpened;
  h.setTabMessageResponder(null);

  assert.equal(refreshResult.success, false);
  assert.match(refreshResult.error, /timed out/);
  assert.deepEqual(h.tabsRemoved, [tabId]);
  assert.equal(h.storageData.get('temporary_proxy_job'), null);
});

test('manual closure of a temporary proxy clears its job without closing another tab', async () => {
  h.tabsRemoved.length = 0;
  h.alarmsCreated.set('temporary-proxy-timeout', { when: Date.now() + 60_000 });
  h.storageData.set('temporary_proxy_job', {
    kind: 'temporary-proxy',
    id: 'temporary-proxy-user-close-test',
    tabId: 778,
    temporary: true,
    phase: 'waiting_ready',
    source: 'manual',
    courseId: 'BIT-778',
    createdAt: Date.now(),
    deadlineAt: Date.now() + 60_000,
    expectedCourseIds: ['BIT-778']
  });

  await fireTabRemoved(778);
  await waitFor(() => h.storageData.get('temporary_proxy_job') === null);

  assert.equal(h.tabsRemoved.length, 0);
  assert.equal(h.storageData.get('temporary_proxy_job'), null);
  assert.equal(h.alarmsCreated.has('temporary-proxy-timeout'), false);
});

test('an emptied course list is recovered from the open learn pages', async () => {
  h.tabMessages.length = 0;
  h.tabsCreated.length = 0;
  h.storageData.set('courses', []);
  h.storageData.set('sync_errors', []);
  h.storageData.set('last_sync', new Date(Date.now() - 60 * 60 * 1000).toISOString());
  h.setTabsQuery([{ id: 95, lastAccessed: 5000 }]);
  // course-discovery reports each course only once per page load, so the SW has to
  // ask. Here the content script re-registers the course when asked.
  h.setTabMessageResponder(async (tabId, msg) => {
    if (msg && msg.type === 'REQUEST_COURSE_LINKS') {
      seedCourses([{ courseId: 'BIT-1', termId: '11', courseName: '数据结构', courseType: 'mooc' }]);
      return { success: true };
    }
    if (msg && msg.type === 'BATCH_API_FETCH') return [{ courseId: 'BIT-1' }];
    return true;
  });

  const res = await sendMessage({ type: 'PAGE_OPENED' });
  assert.equal(res.refreshTriggered, true);
  await new Promise(r => setTimeout(r, 2200));

  const asked = h.tabMessages.filter(t => t.msg && t.msg.type === 'REQUEST_COURSE_LINKS');
  assert.equal(asked.length, 1, 'the open learn page must be asked to re-report');
  assert.equal(asked[0].tabId, 95);
  assert.ok((h.storageData.get('courses') || []).length > 0, 'and the course comes back');
  assert.ok(h.tabMessages.some(t => t.msg && t.msg.type === 'BATCH_API_FETCH'),
    'so the refresh can proceed in the same pass');
});

test('course rediscovery asks every open icourse163 page, not only the learn tabs', async () => {
  h.tabQueryCalls.length = 0;
  h.storageData.set('courses', []);
  h.tabsCreated.length = 0;
  // Nobody is open, so the pass can only be observed through the query it makes.
  h.setTabsQuery([]);
  h.setTabMessageResponder(null);

  await sendMessage({ type: 'TRIGGER_SCRAPE' });

  assert.ok(
    h.tabQueryCalls.some(f => JSON.stringify(f).includes('https://www.icourse163.org/*')),
    'the rediscovery pass must consider every icourse163 page (我的课程 included)'
  );
});

test('a page that never answers cannot hang the rediscovery pass', async () => {
  // Regression: the SW's course rediscovery awaited chrome.tabs.sendMessage with no
  // timeout. A frozen background renderer never settles that promise, so the whole
  // scrape vanished without one log line and the popup spun until it gave up.
  h.tabMessages.length = 0;
  h.tabsCreated.length = 0;
  h.storageData.set('courses', []);
  h.storageData.set('sync_errors', []);
  h.setTabsQuery([{ id: 96, lastAccessed: 6000 }, { id: 97, lastAccessed: 5000 }]);
  h.setTabMessageResponder(async (tabId, msg) => {
    if (msg && msg.type === 'REQUEST_COURSE_LINKS') {
      if (tabId === 96) return new Promise(() => {}); // frozen renderer: never settles
      seedCourses([{ courseId: 'BIT-2', termId: '22', courseName: '操作系统', courseType: 'mooc' }]);
      return { success: true };
    }
    if (msg && msg.type === 'BATCH_API_FETCH') return [{ courseId: 'BIT-2' }];
    return true;
  });

  const warns = [];
  const original = console.warn;
  const startedAt = Date.now();
  let result;
  let elapsed;
  console.warn = (...args) => warns.push(args.map(String).join(' '));
  try {
    result = await sendMessage({ type: 'TRIGGER_SCRAPE' });
    elapsed = Date.now() - startedAt;
  } finally {
    console.warn = original;
  }

  assert.equal(result.success, true, 'the page that answers must still serve the scrape');
  assert.ok(elapsed < 8000, 'the silent page must not stall the pass (took ' + elapsed + 'ms)');
  assert.ok((h.storageData.get('courses') || []).some(c => c.courseId === 'BIT-2'), 'and its course comes back');
  assert.ok(warns.some(l => /did not answer/.test(l) && l.includes('96')), 'the silent page must be reported');
  const asked = h.tabMessages.filter(t => t.msg && t.msg.type === 'REQUEST_COURSE_LINKS').map(t => t.tabId);
  assert.deepEqual(asked.slice().sort(), [96, 97], 'both pages are asked in the same pass');
  const batched = h.tabMessages.filter(t => t.msg && t.msg.type === 'BATCH_API_FETCH').map(t => t.tabId);
  assert.deepEqual(batched, [97],
    'the heavy batch must only go to a page that just answered, never to the silent one');
});

test('a course reported during the probe is scraped in the same pass', async () => {
  // User report (2026-09-21): 复变函数与积分变换 was only ever scraped after being
  // brought to the foreground. Registration used to be one-shot at page load and the
  // SW only asked open pages to re-report when the whole course list was empty, so a
  // course whose page had been sitting in the background (until the browser froze or
  // unloaded it) stayed unknown forever while other courses kept the list non-empty.
  h.tabMessages.length = 0;
  h.tabsCreated.length = 0;
  seedCourses([{ courseId: 'BIT-1', termId: '11', courseName: '数据结构', courseType: 'mooc' }]);
  h.setTabsQuery([{ id: 71, lastAccessed: 7000 }, { id: 72, lastAccessed: 6000 }]);
  h.setTabMessageResponder(async (tabId, msg) => {
    if (msg && msg.type === 'REQUEST_COURSE_LINKS') {
      // Only the second page knows the course the user is missing.
      if (tabId === 72) {
        const known = h.storageData.get('courses') || [];
        seedCourses(known.concat([{ courseId: 'NEU-9', termId: '99', courseName: '复变函数与积分变换', courseType: 'mooc' }]));
      }
      return { success: true };
    }
    if (msg && msg.type === 'BATCH_API_FETCH') return [{ courseId: 'ok' }];
    return true;
  });

  const result = await sendMessage({ type: 'TRIGGER_SCRAPE' });

  assert.equal(result.success, true);
  const batch = h.tabMessages.find(t => t.msg && t.msg.type === 'BATCH_API_FETCH');
  assert.ok(batch, 'the scrape must still run');
  const ids = (batch.msg.courses || []).map(c => c.courseId);
  assert.ok(ids.includes('NEU-9'), 'the course reported during the probe must be fetched in this pass: ' + JSON.stringify(ids));
  assert.ok(ids.includes('BIT-1'), 'along with the courses that were already known');
});

test('when no open page can answer, the skip reason says what to do', async () => {
  // The stale-content-script case: reloading the extension leaves pages that were
  // already open without one, so every ask rejects immediately.
  h.tabsCreated.length = 0;
  h.storageData.set('courses', []);
  h.storageData.set('sync_errors', []);
  h.setTabsQuery([{ id: 98, lastAccessed: 1000 }]);
  h.setTabMessageResponder(async (tabId, msg) => {
    if (msg && msg.type === 'REQUEST_COURSE_LINKS') {
      throw new Error('Could not establish connection. Receiving end does not exist.');
    }
    return true;
  });

  const startedAt = Date.now();
  const result = await sendMessage({ type: 'TRIGGER_SCRAPE' });
  const elapsed = Date.now() - startedAt;

  assert.equal(result.success, false);
  assert.match(result.error, /还没有任何已载入的课程/);
  assert.match(result.error, /刷新已打开的页面/);
  assert.ok(elapsed < 3000, 'a rejected ask must not wait for the settle window (took ' + elapsed + 'ms)');
  assert.equal(h.tabsCreated.length, 0, 'and must not spawn a proxy tab it cannot use');
});

test('an empty course list reports itself instead of failing silently', async () => {
  // Regression: performPeriodicScrape used to bail out here without logging and
  // without recording an error, so an empty popup had no explanation anywhere —
  // neither 错误报告 nor the Service Worker console.
  h.storageData.set('courses', []);
  h.storageData.set('sync_errors', []);
  h.tabsCreated.length = 0;
  // Isolate from the rediscovery test above: with no learn tab open there is nobody
  // to ask, so the empty list must be reported rather than silently ignored.
  h.setTabMessageResponder(null);
  h.setTabsQuery([]);

  const logs = [];
  const original = console.warn;
  console.warn = (...args) => logs.push(args.map(String).join(' '));
  let result;
  try {
    result = await sendMessage({ type: 'TRIGGER_SCRAPE' });
  } finally {
    console.warn = original;
  }

  assert.equal(result.success, false);
  assert.match(result.error, /还没有任何已载入的课程/);
  assert.ok(logs.some(l => l.includes('Periodic scrape skipped')), 'the bail must be logged');
  const errors = h.storageData.get('sync_errors') || [];
  assert.ok(errors.some(e => /抓取跳过/.test(e.error)), 'and must reach 错误报告');
  assert.equal(h.tabsCreated.length, 0);
});

test('a fully-ignored course list says so rather than blaming the login', async () => {
  seedCourses([{ courseId: 'BIT-1', termId: '11', courseName: '数据结构', courseType: 'mooc' }]);
  h.storageData.set('user_settings', { ignoredCourseIds: ['BIT-1'] });
  h.storageData.set('sync_errors', []);

  const result = await sendMessage({ type: 'TRIGGER_SCRAPE' });

  assert.equal(result.success, false);
  assert.match(result.error, /都被跳过/, result.error);
  assert.match(result.error, /已忽略 1 门/);
});

test('manual refresh reports no proxy when only manual courses are known', async () => {
  h.tabsCreated.length = 0;
  h.tabsRemoved.length = 0;
  h.tabMessages.length = 0;
  h.storageData.delete('temporary_proxy_job');
  h.setTabsQuery([]);
  seedCourses([{ courseId: 'manual', termId: 'manual', courseName: '线下作业', courseType: 'manual' }]);

  const result = await sendMessage({ type: 'TRIGGER_SCRAPE' });

  assert.equal(result.success, false);
  assert.match(result.error, /没有可抓取/);
  assert.equal(h.tabsCreated.length, 0);
});

test('notification diagnostics exposes permission, next alarm, and due count', async () => {
  h.notificationsCreated.clear();
  h.alarmsCreated.set('badge-refresh', { scheduledTime: Date.now() + 60_000 });
  h.storageData.set('user_settings', { notificationsEnabled: true, quietHoursEnabled: false });
  seedItem({ uid: 'C1_tid1_ch_le_hw_diagnostics', lastNotificationLevel: null });

  const response = await sendMessage({ type: 'GET_NOTIFICATION_DIAGNOSTICS' });

  assert.equal(response.success, true);
  assert.equal(response.permissionLevel, 'granted');
  assert.equal(response.notificationsApiAvailable, true);
  assert.equal(response.unfinishedCount, 1);
  assert.equal(response.dueNowCount, 1);
  assert.ok(response.alarms.badgeRefresh);
});

test('browser startup sends the first pending daily digest before its configured time', async () => {
  h.notificationsCreated.clear();
  h.storageData.delete('last_digest_date');
  h.storageData.set('user_settings', { dailyDigestEnabled: true, notificationsEnabled: true, quietHoursEnabled: false, dailyDigestHour: 23 });
  seedItem({ uid: 'C1_tid1_ch_le_hw_startup_digest' });

  await h.listeners.onStartup[0]();

  assert.ok(h.notificationsCreated.has('mooc-reminder:daily-digest'));
  assert.equal(typeof h.storageData.get('last_digest_date'), 'string');
});

test('daily digest inside quiet hours defers via retry alarm and keeps the date unset', async () => {
  h.notificationsCreated.clear();
  h.alarmsCreated.clear();
  h.storageData.delete('last_digest_date');
  const now = new Date();
  // a quiet window that definitely contains the current hour
  const quietStart = now.getHours();
  const quietEnd = (now.getHours() + 1) % 24;
  h.storageData.set('user_settings', { dailyDigestEnabled: true, notificationsEnabled: true, quietHoursEnabled: true, quietStart, quietEnd });
  seedItem({ uid: 'C1_tid1_ch_le_hw4' });

  await fireAlarm('daily-digest');

  // suppressed now…
  assert.equal(h.notificationsCreated.size, 0);
  // …but a one-shot retry is scheduled at the quiet end, and the day is NOT
  // marked as sent (create-failure / deferral keeps retry chances open)
  assert.ok(h.alarmsCreated.has('daily-digest-retry'), 'retry alarm should be scheduled');
  assert.equal(h.storageData.has('last_digest_date'), false);
});

test('daily digest outside quiet hours sends once and records the date only after create', async () => {
  h.notificationsCreated.clear();
  h.storageData.delete('last_digest_date');
  h.storageData.set('user_settings', { dailyDigestEnabled: true, notificationsEnabled: true, quietHoursEnabled: false });
  seedItem({ uid: 'C1_tid1_ch_le_hw5' });

  await fireAlarm('daily-digest');

  assert.equal(h.notificationsCreated.size, 1);
  assert.ok(h.notificationsCreated.has('mooc-reminder:daily-digest'));
  assert.equal(typeof h.storageData.get('last_digest_date'), 'string');

  // second trigger same day → already sent, no duplicate
  h.notificationsCreated.clear();
  await fireAlarm('daily-digest');
  assert.equal(h.notificationsCreated.size, 0);
});

// ── backlog regressions (2026-09-04 fixes) ───────────────────────────────

test('notification click opens the SPOC route for a SPOC course item', async () => {
  h.tabsCreated.length = 0;
  seedItem({ uid: 'NEU-2_tid22_ch_le_hw7', courseId: 'NEU-2', termId: '22', pageUrl: '' });
  seedCourses([{ courseId: 'NEU-2', termId: '22', courseName: '大学物理', courseType: 'spoc' }]);

  await fireClick(`mooc-reminder:${encodeURIComponent('NEU-2_tid22_ch_le_hw7')}:due_24h`);

  assert.equal(h.tabsCreated.length, 1);
  assert.equal(
    h.tabsCreated[0].url,
    'https://www.icourse163.org/spoc/learn/NEU-2?tid=22#/learn/testlist'
  );
});

test('concurrent course writes do not drop each other (serialized courses store)', async () => {
  // Both handlers read-modify-write `courses`. Without the serialized store the
  // later write wins and one course disappears.
  h.storageData.set('courses', [
    { courseId: 'BIT-1', termId: '11', courseName: '数据结构', courseType: 'mooc' }
  ]);

  const [links, update] = await Promise.all([
    sendMessage({
      type: 'COURSE_LINKS',
      courses: [{ courseId: 'BIT-1', termId: '11', courseName: '数据结构', courseType: 'mooc' }]
    }),
    sendMessage({
      type: 'COURSE_UPDATE',
      courseId: 'NEU-2', activeTermId: '22', courseName: '大学物理', courseType: 'spoc'
    })
  ]);

  assert.equal(links.success, true);
  assert.equal(update.success, true);
  const byId = new Map((h.storageData.get('courses') || []).map(c => [c.courseId, c]));
  assert.deepEqual([...byId.keys()].sort(), ['BIT-1', 'NEU-2']);
  assert.equal(byId.get('NEU-2').activeTermId, '22');
});

test('ADD_MANUAL_ITEM keeps same-named courses distinct (UID includes courseId)', async () => {
  h.storageData.set('homework_items', []);
  const deadline = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString();

  const first = await sendMessage({
    type: 'ADD_MANUAL_ITEM', title: '读书报告', deadline, courseName: '大学物理', courseId: 'C-A'
  });
  const second = await sendMessage({
    type: 'ADD_MANUAL_ITEM', title: '读书报告', deadline, courseName: '大学物理', courseId: 'C-B'
  });

  assert.equal(first.success, true);
  assert.equal(second.success, true);
  assert.notEqual(first.item.uid, second.item.uid);
  assert.equal(storedItems().length, 2);
});

test('cleared completed items stay cleared across the next API sync', async () => {
  const deadlineMs = new Date('2026-06-30T23:59:00').getTime();
  const course = { courseId: 'BIT-268001', termId: '1460270441', courseName: '数据结构', courseType: 'mooc' };
  const donePayload = {
    result: {
      mocTermDto: {
        chapters: [{
          id: 3, name: '第3章', type: 'chapter',
          lessons: [{
            id: 21, name: '3.1 树', type: 'lesson',
            units: [{ id: 101, name: '单元测验：树', endTime: deadlineMs, mark: 18, totalMark: 20 }]
          }]
        }]
      }
    }
  };
  const unfinishedPayload = {
    result: {
      mocTermDto: {
        chapters: [{
          id: 3, name: '第3章', type: 'chapter',
          lessons: [{
            id: 21, name: '3.1 树', type: 'lesson',
            units: [{ id: 101, name: '单元测验：树', endTime: deadlineMs }]
          }]
        }]
      }
    }
  };

  h.storageData.set('homework_items', []);
  h.storageData.delete('dismissed_completed_uids');
  seedCourses([course]);

  await sendMessage({ type: 'COURSE_API_DATA', course, rawData: donePayload });
  assert.equal(storedItems().length, 1);
  assert.equal(storedItems()[0].checkedOff, true);

  const cleared = await sendMessage({ type: 'CLEAR_COMPLETED' });
  assert.equal(cleared.remaining, 0);
  assert.deepEqual(storedItems(), []);
  assert.equal((h.storageData.get('dismissed_completed_uids') || []).length, 1);

  // Same completed payload again → must NOT resurrect the cleared item.
  await sendMessage({ type: 'COURSE_API_DATA', course, rawData: donePayload });
  assert.deepEqual(storedItems(), []);

  // If the item genuinely becomes unfinished again (e.g. a new attempt), the
  // tombstone is dropped and the item is allowed back.
  await sendMessage({ type: 'COURSE_API_DATA', course, rawData: unfinishedPayload });
  assert.equal(storedItems().length, 1);
  assert.equal(storedItems()[0].checkedOff, false);
  assert.deepEqual(h.storageData.get('dismissed_completed_uids') || [], []);
});

test('COURSE_API_DATA merges new-exam list usedTryCount into an existing SPOC exam', async () => {
  const deadline = new Date('2026-11-05T21:59:00').getTime();
  const course = { courseId: 'NEU-1486374162', termId: '1488279445', courseType: 'spoc' };
  const dto = {
    result: { mocTermDto: { chapters: [{
      id: 1253331006, name: '第1章',
      exam: {
        id: 1259077203, examId: 1233693854, chapterId: 1253331006,
        name: '期中考试', contentType: 6, deadline, score: 56, usedTryCount: 0
      }
    }] } }
  };
  const newExamRawData = JSON.stringify({
    code: 0,
    result: [{
      id: 1233693854, chapterId: 1253331006, name: '期中考试',
      usedTryCount: 1, tryTime: 1
    }]
  });
  h.storageData.set('homework_items', []);
  seedCourses([course]);

  const response = await sendMessage({ type: 'COURSE_API_DATA', course, rawData: dto, newExamRawData });

  assert.equal(response.success, true);
  const items = storedItems();
  assert.equal(items.length, 1);
  assert.equal(items[0].title, '期中考试');
  assert.equal(items[0].usedTryCount, 1);
  assert.equal(items[0].examSubmitted, true);
  assert.equal(items[0].checkedOff, true);
});

test('RESET_DATA clears the dismissed tombstone list', async () => {
  h.storageData.set('dismissed_completed_uids', ['X_tid1_ch_le_hw1']);
  h.storageData.set('courses', [{ courseId: 'BIT-9', termId: '9', courseType: 'mooc' }]);

  const result = await sendMessage({ type: 'RESET_DATA' });

  assert.equal(result.success, true);
  assert.deepEqual(h.storageData.get('dismissed_completed_uids'), []);
  assert.deepEqual(h.storageData.get('courses'), []);
});

// ── SPOC click-target regression (backlog: popup opens the plain MOOC page) ──
//
// A SPOC course shares its courseId with the plain MOOC course of the same name,
// and `courses` holds one record per courseId — so a /learn/ link harvest of the
// same courseId used to demote the record's courseType to 'mooc', which sent the
// popup click to /learn/. These tests pin the three defences: the frozen route
// URL, the sticky SPOC classification, and the extractor's courseType.

const SPOC_ROUTE_URL = 'https://www.icourse163.org/spoc/learn/NEU-1474956162?tid=1476735472#/learn/content';
const SPOC_API_TERM_ID = '1476504498';
const spocCourseRecord = () => (h.storageData.get('courses') || []).find(c => c && c.courseId === 'NEU-1474956162');

test('SPOC route URL survives a MOOC link harvest and drives the click target', async () => {
  h.storageData.set('homework_items', []);
  h.storageData.delete('dismissed_completed_uids');
  seedCourses([{
    courseId: 'NEU-1474956162', termId: '1476735472', courseName: '大学物理（SPOC）', courseType: 'spoc'
  }]);

  // 1) The SPOC page reports the real API termId plus the route URL it loaded.
  const upd = await sendMessage({
    type: 'COURSE_UPDATE',
    courseId: 'NEU-1474956162',
    activeTermId: SPOC_API_TERM_ID,
    courseName: '大学物理（SPOC）',
    courseType: 'spoc',
    routeUrl: SPOC_ROUTE_URL
  });
  assert.equal(upd.success, true);
  assert.equal(spocCourseRecord().pageUrl, SPOC_ROUTE_URL);
  assert.equal(spocCourseRecord().activeTermId, SPOC_API_TERM_ID);

  // 2) A plain /learn/ harvest of the SAME courseId must not demote the record:
  //    not its courseType, name, route termId, or frozen route URL.
  await sendMessage({
    type: 'COURSE_LINKS',
    courses: [{ courseId: 'NEU-1474956162', termId: '999999', courseName: '大学物理', courseType: 'mooc' }]
  });
  assert.equal(spocCourseRecord().courseType, 'spoc');
  assert.equal(spocCourseRecord().courseName, '大学物理（SPOC）');
  assert.equal(spocCourseRecord().termId, '1476735472');
  assert.equal(spocCourseRecord().pageUrl, SPOC_ROUTE_URL);

  // 3) A full API sync: items self-describe their type and inherit the route URL.
  const payload = {
    result: {
      mocTermDto: {
        chapters: [{
          id: 1, name: '第1章', type: 'chapter',
          lessons: [{
            id: 2, name: '1.1', type: 'lesson',
            units: [{
              id: 77, name: '第一章作业', contentType: 3,
              test: { deadline: Date.now() + 86400000, usedTryCount: 0 }
            }]
          }]
        }]
      }
    }
  };
  const sync = await sendMessage({
    type: 'COURSE_API_DATA',
    course: {
      courseId: 'NEU-1474956162', termId: SPOC_API_TERM_ID,
      courseName: '大学物理（SPOC）', schoolName: '', courseType: 'spoc'
    },
    rawData: payload
  });
  assert.equal(sync.success, true);
  assert.equal(storedItems().length, 1);
  const item = storedItems()[0];
  assert.equal(item.courseType, 'spoc');   // runtime extractor no longer drops courseType
  assert.equal(item.pageUrl, SPOC_ROUTE_URL);
  assert.equal(item.termId, SPOC_API_TERM_ID); // uid stays keyed on the API termId
  // The API payload's termId is the API id, not a route id — it must NOT clobber
  // the route termId harvested from the learn link, otherwise the /spoc/learn/
  // URL would be rebuilt with the wrong `tid`.
  assert.equal(spocCourseRecord().termId, '1476735472');

  // 4) Clicking opens the SPOC route with the ROUTE termId, not the API one.
  h.tabsCreated.length = 0;
  await fireClick(`mooc-reminder:${encodeURIComponent(item.uid)}:due_24h`);
  assert.equal(h.tabsCreated.length, 1);
  assert.equal(
    h.tabsCreated[0].url,
    'https://www.icourse163.org/spoc/learn/NEU-1474956162?tid=1476735472#/learn/testlist'
  );
});

test('BATCH_API_FETCH derives SPOC from activeTermId when courseType was demoted', async () => {
  h.tabMessages.length = 0;
  h.setTabMessageResponder(null);
  h.setTabUpdateResponder(null);
  h.storageData.delete('temporary_proxy_job');
  h.setTabsQuery([{ id: 33, lastAccessed: 5000 }]);
  // activeTermId is only ever written from a real SPOC page, so it must outrank
  // the courseType that a weak /learn/ harvest has already demoted to 'mooc'.
  seedCourses([{
    courseId: 'NEU-1474956162', termId: '1476735472', activeTermId: SPOC_API_TERM_ID,
    courseName: '大学物理', courseType: 'mooc'
  }]);
  h.storageData.set('last_sync', new Date(Date.now() - 60 * 60 * 1000).toISOString());

  const res = await sendMessage({ type: 'PAGE_OPENED' });
  assert.equal(res.refreshTriggered, true);
  await new Promise(r => setTimeout(r, 1500));

  const batch = h.tabMessages.find(t => t.msg && t.msg.type === 'BATCH_API_FETCH');
  assert.ok(batch, 'expected a BATCH_API_FETCH to be dispatched');
  const course = batch.msg.courses.find(c => c.courseId === 'NEU-1474956162');
  assert.equal(course.courseType, 'spoc');
  assert.equal(course.termId, SPOC_API_TERM_ID);
});

test('锚点采集（弱信号）不能给已有课程改名，课程页自报可以', async () => {
  // 2026-09-23 用户报的幽灵课程：courseId=NEU-1474956162（SPOC 大学物理）的名字被页面
  // 锚点文本写成了「牛顿第二定律」，类型还留在 'mooc'（0 条作业）。锚点文本可以是章节名
  // 或推荐位标题，所以弱信号只能填空名字，不能覆盖已有名字；课程页自报（main.js）才是权威。
  seedCourses([{ courseId: 'NEU-1474956162', termId: '1488001444', courseName: '大学物理', courseType: 'mooc' }]);
  const record = () => (h.storageData.get('courses') || []).find(c => c && c.courseId === 'NEU-1474956162');
  const homeSender = { tab: { id: 9, url: 'https://www.icourse163.org/' } };
  const learnSender = { tab: { id: 10, url: 'https://www.icourse163.org/learn/NEU-1474956162?tid=1488001444' } };

  // 1) 非学习页来的锚点：不改名，但仍更新 termId（「我的课程」页是 termId 的正当来源）
  await sendMessage({
    type: 'COURSE_LINKS',
    courses: [{ courseId: 'NEU-1474956162', termId: '999999', courseName: '牛顿第二定律', courseType: 'mooc' }]
  }, homeSender);
  assert.equal(record().courseName, '大学物理');
  assert.equal(record().termId, '999999');

  // 2) 课程页自报：名字权威，允许修正
  await sendMessage({
    type: 'COURSE_LINKS',
    courses: [{ courseId: 'NEU-1474956162', termId: '1488001444', courseName: '大学物理（力学、电磁学）', courseType: 'mooc' }]
  }, learnSender);
  assert.equal(record().courseName, '大学物理（力学、电磁学）');

  // 3) 新课程仍能从锚点拿到名字（否则「我的课程」页就白采集了）
  await sendMessage({
    type: 'COURSE_LINKS',
    courses: [{ courseId: 'BIT-268001', termId: '555', courseName: '数据结构', courseType: 'mooc' }]
  }, homeSender);
  assert.equal((h.storageData.get('courses') || []).find(c => c && c.courseId === 'BIT-268001').courseName, '数据结构');

  // 4) 课程页自报但一时读不到名字（courseName 为空）→ 不能清掉已有课程名。
  //    upsertCourse 是浅合并，早先这条路径会把名字写成空串（列表里变成「未知课程」），
  //    而 main.js 的注释一直声称「SW 不会用空名字覆盖非空名字」。
  await sendMessage({
    type: 'COURSE_LINKS',
    courses: [{ courseId: 'NEU-1474956162', termId: '1488001444', courseName: '', courseType: 'mooc' }]
  }, learnSender);
  assert.equal(record().courseName, '大学物理（力学、电磁学）');
});

test('COURSE_UPDATE rejects a non-learn routeUrl instead of storing it', async () => {
  seedCourses([]);
  await sendMessage({
    type: 'COURSE_UPDATE',
    courseId: 'NEU-1474956162',
    activeTermId: SPOC_API_TERM_ID,
    courseName: '大学物理（SPOC）',
    courseType: 'spoc',
    routeUrl: 'https://evil.example.com/spoc/learn/NEU-1474956162?tid=1'
  });
  // The record is still created (courseType/activeTermId are valid), but no
  // untrusted URL is persisted: isIcCourseLearnUrl gates the origin.
  assert.equal(spocCourseRecord().courseType, 'spoc');
  assert.equal(spocCourseRecord().pageUrl, undefined);
});

test('a 2026-10 /mooc/learn/ tab counts as a course page, so its self-report is authoritative', async () => {
  // isIcCourseLearnUrl 决定 COURSE_LINKS 是「课程页自报」（名字权威、可改名）还是
  // 「锚点弱信号」（只能填空名字）。普通 MOOC 的课程页搬到 /mooc/learn/ 之后，这条
  // 判定必须仍然成立——否则新前缀页面报上来的课程名永远纠正不了。
  seedCourses([{ courseId: 'BIT-268001', termId: '1460270441', courseName: '某个章节名', courseType: 'mooc' }]);
  const sender = {
    tab: { id: 12, url: 'https://www.icourse163.org/mooc/learn/BIT-268001?tid=1460270441#/learn/testlist' }
  };
  await sendMessage({
    type: 'COURSE_LINKS',
    courses: [{ courseId: 'BIT-268001', termId: '1460270441', courseName: '数据结构', courseType: 'mooc' }]
  }, sender);
  const record = (h.storageData.get('courses') || []).find(c => c && c.courseId === 'BIT-268001');
  assert.equal(record.courseName, '数据结构', 'a course-page self-report may correct the name');
});

test('a self-reported route is frozen, and old/new route reports stay one course', async () => {
  // 「新路由的课跳新地址，旧路由的课跳旧地址」靠的就是这里：课程页自报它此刻所在的
  // 地址，SW 冻结成 pageUrl。同时课程记录仍只按 courseId 建索引——同一门课先后以
  // 新旧两种路由上报，必须还是**一条**记录（否则 popup 会出现两门课、条目重复）。
  seedCourses([]);
  const oldSender = { tab: { id: 21, url: 'https://www.icourse163.org/learn/NEU-1002822009?tid=1488060444#/learn/testlist' } };
  const newSender = { tab: { id: 22, url: 'https://www.icourse163.org/mooc/learn/NEU-1002822009/assessments?tid=1488060444' } };

  await sendMessage({
    type: 'COURSE_LINKS',
    courses: [{ courseId: 'NEU-1002822009', termId: '1488060444', courseName: '概率论与数理统计', courseType: 'mooc' }],
    routeUrl: 'https://www.icourse163.org/learn/NEU-1002822009?tid=1488060444#/learn/testlist'
  }, oldSender);
  let courses = h.storageData.get('courses') || [];
  assert.equal(courses.length, 1);
  assert.equal(courses[0].pageUrl, 'https://www.icourse163.org/learn/NEU-1002822009?tid=1488060444#/learn/testlist');

  // 同一门课换到新路由打开：还是一条记录，route 更新为新地址
  await sendMessage({
    type: 'COURSE_LINKS',
    courses: [{ courseId: 'NEU-1002822009', termId: '1488060444', courseName: '概率论与数理统计', courseType: 'mooc' }],
    routeUrl: 'https://www.icourse163.org/mooc/learn/NEU-1002822009/assessments?tid=1488060444'
  }, newSender);
  courses = h.storageData.get('courses') || [];
  assert.equal(courses.filter(c => c && c.courseId === 'NEU-1002822009').length, 1, 'one record per courseId, regardless of route');
  assert.equal(courses[0].pageUrl, 'https://www.icourse163.org/mooc/learn/NEU-1002822009/assessments?tid=1488060444');
  assert.equal(courses[0].termId, '1488060444');
});

test('only a real course page may freeze a route', async () => {
  // 锚点采集页（首页/我的课程）与插件的临时代理页都不得写 pageUrl：
  // 前者地址不是课程路由，后者的地址是插件自己拼的旧路由，都不是用户的选择。
  seedCourses([]);
  const homeSender = { tab: { id: 23, url: 'https://www.icourse163.org/' } };
  await sendMessage({
    type: 'COURSE_LINKS',
    courses: [{ courseId: 'BIT-268001', termId: '1460270441', courseName: '数据结构', courseType: 'mooc' }],
    routeUrl: 'https://www.icourse163.org/mooc/learn/BIT-268001/assessments?tid=1460270441'
  }, homeSender);
  let record = (h.storageData.get('courses') || []).find(c => c && c.courseId === 'BIT-268001');
  assert.equal(record.pageUrl, undefined, 'a harvested anchor page cannot freeze a route');

  // 临时代理页：SW 自己拥有这个 tab，它的自报不能覆盖用户真实打开过的路由
  h.storageData.set('temporary_proxy_job', {
    kind: 'temporary-proxy', id: 'proxy-test-1', tabId: 31, temporary: true, phase: 'waiting_ready'
  });
  const proxySender = { tab: { id: 31, url: 'https://www.icourse163.org/learn/BIT-268001?tid=1460270441#/learn/testlist' } };
  await sendMessage({
    type: 'COURSE_LINKS',
    courses: [{ courseId: 'BIT-268001', termId: '1460270441', courseName: '数据结构', courseType: 'mooc' }],
    routeUrl: 'https://www.icourse163.org/learn/BIT-268001?tid=1460270441#/learn/testlist'
  }, proxySender);
  record = (h.storageData.get('courses') || []).find(c => c && c.courseId === 'BIT-268001');
  assert.equal(record.pageUrl, undefined, 'the temporary proxy must not freeze its own legacy URL');
  h.storageData.delete('temporary_proxy_job');
});

test('notification click prefers the frozen new-route URL over the legacy fallback', async () => {
  h.notificationsCreated.clear();
  h.tabsCreated.length = 0;
  h.storageData.delete('temporary_proxy_job');
  seedCourses([{
    courseId: 'NEU-1002822009', termId: '1488060444', courseName: '概率论与数理统计', courseType: 'mooc',
    pageUrl: 'https://www.icourse163.org/mooc/learn/NEU-1002822009/assessments?tid=1488060444'
  }]);
  // 老条目自身没有 pageUrl —— 兜底用的是课程记录里冻结的那条路由
  seedItem({ uid: 'NEU-1002822009_tid1488060444_ch1_le2_hw5', courseId: 'NEU-1002822009', termId: '1488060444', pageUrl: '' });

  const id = `mooc-reminder:${encodeURIComponent('NEU-1002822009_tid1488060444_ch1_le2_hw5')}:due_24h`;
  await fireClick(id);

  assert.equal(h.tabsCreated.length, 1);
  assert.equal(
    h.tabsCreated[0].url,
    'https://www.icourse163.org/mooc/learn/NEU-1002822009/assessments?tid=1488060444'
  );
});

// ── near-miss diagnostics in the RUNTIME copy ────────────────────────────
// The SPOC bug happened because the inlined runtime extractor had drifted from
// the tested shared copy. This pins the near-miss reporting on the copy that
// actually runs, so the two cannot silently diverge again on this behaviour.

test('the runtime extractor reports content-type near misses (copies stay in sync)', async () => {
  h.storageData.set('homework_items', []);
  h.storageData.delete('dismissed_completed_uids');
  seedCourses([{ courseId: 'NEU-1', termId: '1', courseName: '模拟电子技术', courseType: 'mooc' }]);

  const deadline = Date.now() + 86400000;
  const payload = {
    result: {
      mocTermDto: {
        chapters: [{
          id: 1, name: '第1章', type: 'chapter',
          lessons: [{
            id: 11, name: '1.1', type: 'lesson',
            units: [
              { id: 101, name: '第一章 测验', contentType: 2, test: { deadline } },
              { id: 102, name: '“Multisim” 对应的测试', contentType: 9, test: { deadline } }
            ]
          }]
        }]
      }
    }
  };

  const logs = [];
  const original = console.log;
  console.log = (...args) => logs.push(args.map(String).join(' '));
  let res;
  try {
    res = await sendMessage({
      type: 'COURSE_API_DATA',
      course: { courseId: 'NEU-1', termId: '1', courseName: '模拟电子技术', schoolName: '', courseType: 'mooc' },
      rawData: payload
    });
  } finally {
    console.log = original;
  }

  assert.equal(res.success, true);
  assert.equal(res.itemCount, 1, 'only the recognised contentType is extracted');
  const line = logs.find((l) => l.includes('被类型门槛拦下'));
  assert.ok(line, 'the inlined runtime copy must report near misses like the shared one');
  assert.match(line, /"contentType":"9"/);
});

// Same-name dedup must be scoped to one chapter in the RUNTIME copy too — the
// 2026-10 智慧慕课 course names every week's homework 「本周作业」.
test('the runtime extractor keeps same-named items from different chapters', async () => {
  h.storageData.set('homework_items', []);
  h.storageData.delete('dismissed_completed_uids');
  seedCourses([{ courseId: 'NEU-1002123005', termId: '1488158441', courseName: '高级语言程序设计', courseType: 'mooc' }]);

  const deadline = Date.now() + 86400000;
  const chapters = [];
  for (let w = 0; w < 8; w++) {
    chapters.push({
      id: 1252615054 + w, name: '第' + (w + 1) + '周', type: 'chapter',
      lessons: [{ id: 9000 + w, name: '课时', type: 'lesson', units: [] }],
      homeworks: [{ id: 1278713336 + w, name: '本周作业', contentType: 3, deadline, totalScore: 30 }],
      quizs: [{ id: 1278713335 + w, name: '本周测验', contentType: 2, deadline, totalScore: 10 }]
    });
  }

  const res = await sendMessage({
    type: 'COURSE_API_DATA',
    course: { courseId: 'NEU-1002123005', termId: '1488158441', courseName: '高级语言程序设计', schoolName: '东北大学', courseType: 'mooc' },
    rawData: { result: { mocTermDto: { chapters } } }
  });

  assert.equal(res.success, true);
  assert.equal(res.itemCount, 16, 'the inline copy must not name-dedup across chapters');
});

// 2026-10 新版学习页把考试放在 React Flight 数据里（issue #15）。main.js 把内联
// 脚本转给 SW，SW 从这里取出 outline.exams；真机页面形状见 issue 的 DOM dump。
test('PAGE_RSC_DATA adds exams from the new learn shell Flight payload', async () => {
  h.storageData.set('homework_items', []);
  h.storageData.delete('dismissed_completed_uids');
  seedCourses([{ courseId: 'NEU-1001638003', termId: '1487856456', courseName: '复变函数与积分变换', courseType: 'mooc' }]);

  const deadline = new Date('2026-11-06T22:00:00').getTime();
  const outline = {
    termId: '1487856456', courseId: '1001638003', chapters: [],
    exams: [{
      id: '1233326285', name: '期末考试', taskType: 'exam', examKind: 'legacy',
      status: 'submitted', deadline, totalScore: 100,
      parts: [{ id: '1258593238', name: '客观题', deadline, usedTryCount: 0 }]
    }]
  };
  const flight = '14:["$","$L21",null,{"outline":' + JSON.stringify(outline) + '}]';
  const script = 'self.__next_f.push([1,' + JSON.stringify(flight) + '])';

  const res = await sendMessage({
    type: 'PAGE_RSC_DATA',
    course: { courseId: 'NEU-1001638003', termId: '1487856456', courseName: '复变函数与积分变换', schoolName: '东北大学', courseType: 'mooc' },
    text: script
  });

  assert.equal(res.success, true);
  assert.equal(res.found, true);
  assert.equal(res.itemCount, 1);
  const items = h.storageData.get('homework_items');
  const exam = items.find((i) => i.title === '期末考试');
  assert.ok(exam, 'the exam must be stored');
  assert.equal(exam.type, 'exam');
  assert.equal(exam.checkedOff, false);
  assert.equal(exam.examSubmitted, false, 'part submitStatus/usedTryCount is the source of truth, not top-level status');
  assert.equal(new Date(exam.deadline).getTime(), deadline, 'deadline keeps the epoch value');
});

test('exam submission from Flight survives later DTO payloads without parts', async () => {
  h.storageData.set('homework_items', []);
  h.storageData.delete('dismissed_completed_uids');
  const deadline = new Date('2027-01-07T23:30:00').getTime();
  const course = {
    courseId: 'NEU-1002822009', termId: '1488060444', courseName: '概率论与数理统计',
    schoolName: '东北大学', courseType: 'mooc'
  };
  seedCourses([course]);

  const outline = {
    termId: '1488060444', courseId: '1002822009', chapters: [],
    exams: [{
      id: '1233328284', name: '期末考试', taskType: 'exam', nodeType: 'legacy-exam',
      status: 'submitted', deadline, totalScore: 100,
      parts: [{ id: '1258593956', name: '客观题', deadline, submitStatus: 2, usedTryCount: 1 }]
    }]
  };
  const flight = '14:["$","$L21",null,{"outline":' + JSON.stringify(outline) + '}]';
  const script = 'self.__next_f.push([1,' + JSON.stringify(flight) + '])';
  await sendMessage({ type: 'PAGE_RSC_DATA', course, text: script });

  let exams = h.storageData.get('homework_items').filter((i) => i.type === 'exam');
  assert.equal(exams.length, 1);
  assert.equal(exams[0].checkedOff, true);
  assert.equal(exams[0].examSubmitted, true);
  assert.equal(exams[0].completionReason, 'auto');

  // chapter.exam from the older DTO shape has no parts. It must not flip the
  // exam back to unfinished just because it cannot see the submission state.
  for (let i = 0; i < 2; i++) {
    await sendMessage({
      type: 'COURSE_API_DATA',
      course,
      rawData: { result: { mocTermDto: { chapters: [{
        id: '1252504312', name: '期末考试', nodeType: 'legacy-exam', examId: '1233328284',
        contentType: 2, lessons: [],
        exam: {
          id: '1233328284', name: '2026-2027学年秋季学期期末试卷',
          deadline, totalScore: 100, contentType: 6
        }
      }] } } }
    });
  }

  exams = h.storageData.get('homework_items').filter((i) => i.type === 'exam');
  assert.equal(exams.length, 1);
  assert.equal(exams[0].checkedOff, true);
  assert.equal(exams[0].examSubmitted, true);
});

test('an exam explicitly reported unsubmitted can revert an earlier auto completion', async () => {
  h.storageData.set('homework_items', []);
  h.storageData.delete('dismissed_completed_uids');
  const deadline = new Date('2027-01-07T23:30:00').getTime();
  const course = {
    courseId: 'NEU-1002822009', termId: '1488060444', courseName: '概率论与数理统计',
    schoolName: '东北大学', courseType: 'mooc'
  };
  seedCourses([course]);
  h.storageData.set('homework_items', [{
    uid: 'NEU-1002822009_tid1488060444_ch_le_hw1233328284',
    courseId: course.courseId, termId: course.termId, title: '期末考试', type: 'exam',
    examId: '1233328284', homeworkId: '1233328284', deadline: new Date(deadline).toISOString(),
    checkedOff: true, manuallyCheckedOff: false, autoDetectedCompleted: true,
    completionReason: 'auto', status: 'completed', examSubmitted: true, apiCompleted: true,
    firstSeen: '2026-12-01T00:00:00.000Z'
  }]);

  const outline = {
    termId: '1488060444', courseId: '1002822009', chapters: [],
    exams: [{
      id: '1233328284', name: '期末考试', taskType: 'exam', nodeType: 'legacy-exam',
      status: 'submitted', deadline, totalScore: 100,
      parts: [{ id: '1258593956', name: '客观题', deadline, submitStatus: 0, usedTryCount: 0 }]
    }]
  };
  const flight = '14:["$","$L21",null,{"outline":' + JSON.stringify(outline) + '}]';
  const script = 'self.__next_f.push([1,' + JSON.stringify(flight) + '])';
  await sendMessage({ type: 'PAGE_RSC_DATA', course, text: script });

  const exam = h.storageData.get('homework_items').find((i) => i.type === 'exam');
  assert.equal(exam.examSubmitted, false);
  assert.equal(exam.checkedOff, false);
  assert.equal(exam.status, 'unfinished');
});

test('the same exam arriving from term DTO and Flight data is stored once', async () => {
  h.storageData.set('homework_items', []);
  h.storageData.delete('dismissed_completed_uids');
  seedCourses([{ courseId: 'NEU-1002822009', termId: '1488060444', courseName: '概率论与数理统计', courseType: 'mooc' }]);

  const deadline = new Date('2027-01-07T23:30:00').getTime();
  const course = { courseId: 'NEU-1002822009', termId: '1488060444', courseName: '概率论与数理统计', schoolName: '东北大学', courseType: 'mooc' };

  // Source 1: the term DTO's chapter.exam (full paper title, chapter-scoped UID).
  await sendMessage({
    type: 'COURSE_API_DATA',
    course,
    rawData: { result: { mocTermDto: { chapters: [{
      id: '1252504312', name: '期末考试', nodeType: 'legacy-exam', examId: '1233328284',
      contentType: 2, lessons: [],
      exam: { id: '1233328284', name: '2026-2027学年秋季学期期末试卷', deadline, totalScore: 100, contentType: 6 }
    }] } } }
  });

  // Source 2: the new learn page's outline.exams (short title, no chapter context).
  const outline = {
    termId: '1488060444', courseId: '1002822009', chapters: [],
    exams: [{
      id: '1233328284', name: '期末考试', taskType: 'exam', nodeType: 'legacy-exam',
      deadline, totalScore: 100
    }]
  };
  const script = 'self.__next_f.push([1,' + JSON.stringify('14:["$","$L21",null,{"outline":' + JSON.stringify(outline) + '}]') + '])';
  const res = await sendMessage({ type: 'PAGE_RSC_DATA', course, text: script });

  assert.equal(res.success, true);
  const exams = h.storageData.get('homework_items').filter((i) => i.type === 'exam');
  assert.equal(exams.length, 1, 'the two payload shapes refer to one platform exam');
  // Deadline strings carry the runner's local offset; compare the instant so the
  // test is independent of the CI machine's timezone.
  assert.equal(new Date(exams[0].deadline).getTime(), deadline, 'the merged exam keeps the original instant');
});

test('reconcile collapses two already-stored copies of the same exam', async () => {
  const deadlineMs = new Date('2027-01-07T23:30:00').getTime();
  const deadline = new Date(deadlineMs).toISOString();
  const base = {
    courseId: 'NEU-1002822009', termId: '1488060444', courseName: '概率论与数理统计',
    type: 'exam', homeworkId: '1233328284', checkedOff: false, manuallyCheckedOff: false,
    deadline, pageUrl: ''
  };
  h.storageData.set('homework_items', [
    { ...base, uid: 'NEU-1002822009_tid1488060444_ch1252504312_le_hw1233328284',
      title: '2026-2027学年秋季学期期末试卷', manuallyCheckedOff: true, checkedOff: true,
      completionReason: 'manual', firstSeen: '2026-11-01T00:00:00.000Z' },
    { ...base, uid: 'NEU-1002822009_tid1488060444_ch_le_hw1233328284',
      title: '期末考试', firstSeen: '2026-12-01T00:00:00.000Z' }
  ]);
  h.storageData.delete('dismissed_completed_uids');
  seedCourses([{ courseId: 'NEU-1002822009', termId: '1488060444', courseName: '概率论与数理统计', courseType: 'mooc' }]);

  const course = { courseId: 'NEU-1002822009', termId: '1488060444', courseName: '概率论与数理统计', courseType: 'mooc' };
  const outline = {
    termId: '1488060444', courseId: '1002822009', chapters: [],
    exams: [{ id: '1233328284', name: '期末考试', taskType: 'exam', nodeType: 'legacy-exam', deadline: deadlineMs, totalScore: 100 }]
  };
  const script = 'self.__next_f.push([1,' + JSON.stringify('14:["$","$L21",null,{"outline":' + JSON.stringify(outline) + '}]') + '])';
  await sendMessage({ type: 'PAGE_RSC_DATA', course, text: script });

  const exams = h.storageData.get('homework_items').filter((i) => i.type === 'exam');
  assert.equal(exams.length, 1, 'existing duplicates must collapse on the next sync');
  assert.equal(exams[0].manuallyCheckedOff, true, 'manual completion from either copy survives');
  assert.equal(exams[0].checkedOff, true);
  assert.equal(exams[0].firstSeen, '2026-11-01T00:00:00.000Z');
});

// ── update check (backlog: 客户端插件提醒有更新) ──────────────────────────
//
// The running version in the harness stub is 1.0.0 (chrome.runtime.getManifest).

function releasePayload(version, extra) {
  return {
    tag_name: 'v' + version,
    html_url: 'https://github.com/furina061006/MOOC_reminder/releases/tag/v' + version,
    body: 'notes for ' + version,
    published_at: '2026-09-18T00:00:00Z',
    assets: [{
      name: 'mooc-reminder-v' + version + '.zip',
      browser_download_url: 'https://github.com/furina061006/MOOC_reminder/releases/download/v' +
        version + '/mooc-reminder-v' + version + '.zip'
    }],
    ...(extra || {})
  };
}
const jsonResponder = payload => async () => ({ ok: true, status: 200, json: async () => payload });

/** Reset everything the update check touches, with no homework in the way. */
function arrangeUpdateCheck(settings) {
  h.notificationsCreated.clear();
  h.storageData.set('homework_items', []);
  h.storageData.delete('update_status');
  h.storageData.set('user_settings', Object.assign(
    { notificationsEnabled: true, quietHoursEnabled: false }, settings || {}
  ));
  fetchCalls.length = 0;
}

test('badge-refresh notices a newer release and notifies once per version', async () => {
  arrangeUpdateCheck({ autoCheckUpdates: true });
  setFetchResponder(jsonResponder(releasePayload('1.2.0')));

  await fireAlarm('badge-refresh');

  const status = h.storageData.get('update_status');
  assert.equal(status.currentVersion, '1.0.0');
  assert.equal(status.latestVersion, '1.2.0');
  assert.equal(status.updateAvailable, true);
  assert.equal(status.notifiedVersion, '1.2.0');
  assert.equal(status.error, null);
  assert.equal(h.notificationsCreated.size, 1);
  assert.ok(h.notificationsCreated.has('mooc-reminder:update:1.2.0'));
  assert.match(h.notificationsCreated.get('mooc-reminder:update:1.2.0').message, /1\.0\.0 → v1\.2\.0/);

  // The same version on the next tick must not nag again.
  h.notificationsCreated.clear();
  await fireAlarm('badge-refresh');
  assert.equal(h.notificationsCreated.size, 0);
  assert.equal(h.storageData.get('update_status').notifiedVersion, '1.2.0');

  // A genuinely newer release re-arms the announcement.
  setFetchResponder(jsonResponder(releasePayload('1.3.0')));
  await fireAlarm('badge-refresh');
  assert.ok(h.notificationsCreated.has('mooc-reminder:update:1.3.0'));
});

test('an up-to-date release reports no update and notifies nobody', async () => {
  arrangeUpdateCheck({ autoCheckUpdates: true });
  setFetchResponder(jsonResponder(releasePayload('1.0.0')));

  await fireAlarm('badge-refresh');

  const status = h.storageData.get('update_status');
  assert.equal(status.updateAvailable, false);
  assert.equal(status.notifiedVersion, null);
  assert.equal(h.notificationsCreated.size, 0);
});

test('a failed check keeps the last known answer instead of clearing it', async () => {
  arrangeUpdateCheck({ autoCheckUpdates: true });
  setFetchResponder(jsonResponder(releasePayload('1.2.0')));
  await fireAlarm('badge-refresh');

  h.notificationsCreated.clear();
  setFetchResponder(async () => { throw new Error('offline'); });
  await fireAlarm('badge-refresh');

  const status = h.storageData.get('update_status');
  assert.equal(status.latestVersion, '1.2.0', 'a network hiccup must not blank the version');
  assert.equal(status.updateAvailable, true, 'the indicator must stay truthful');
  assert.match(status.error, /offline/);
  assert.equal(h.notificationsCreated.size, 0, 'a failed check re-announces nothing');
});

test('a non-OK HTTP response is treated as a failed check', async () => {
  arrangeUpdateCheck({ autoCheckUpdates: true });
  setFetchResponder(async () => ({ ok: false, status: 403, json: async () => ({}) }));

  await fireAlarm('badge-refresh');

  const status = h.storageData.get('update_status');
  assert.match(status.error, /403/);
  assert.equal(status.updateAvailable, false);
});

test('autoCheckUpdates=false skips the automatic check entirely', async () => {
  arrangeUpdateCheck({ autoCheckUpdates: false });
  setFetchResponder(jsonResponder(releasePayload('9.9.9')));

  await fireAlarm('badge-refresh');

  assert.equal(fetchCalls.length, 0, 'turning the switch off must stop all network traffic');
  assert.equal(h.storageData.get('update_status'), undefined);
});

test('a prerelease is never advertised', async () => {
  arrangeUpdateCheck({ autoCheckUpdates: true });
  setFetchResponder(jsonResponder(releasePayload('2.0.0', { prerelease: true })));

  await fireAlarm('badge-refresh');

  assert.equal(h.storageData.get('update_status').updateAvailable, false);
  assert.equal(h.notificationsCreated.size, 0);
});

test('quiet hours defer the update notification without burning the once-per-version flag', async () => {
  const hour = new Date().getHours();
  // Build a quiet window that contains the current hour.
  arrangeUpdateCheck({ autoCheckUpdates: true, quietHoursEnabled: true, quietStart: hour, quietEnd: (hour + 1) % 24 });
  setFetchResponder(jsonResponder(releasePayload('1.2.0')));

  await fireAlarm('badge-refresh');

  const status = h.storageData.get('update_status');
  assert.equal(status.updateAvailable, true);
  assert.equal(h.notificationsCreated.size, 0, 'quiet hours must suppress it');
  assert.equal(status.notifiedVersion, null, 'and must not consume the one-shot flag');

  // Outside quiet hours the very next tick delivers it.
  h.storageData.set('user_settings', { autoCheckUpdates: true, quietHoursEnabled: false });
  await fireAlarm('badge-refresh');
  assert.ok(h.notificationsCreated.has('mooc-reminder:update:1.2.0'));
});

test('CHECK_UPDATES bypasses the toggle, and the notification click opens the ZIP', async () => {
  arrangeUpdateCheck({ autoCheckUpdates: false });
  setFetchResponder(jsonResponder(releasePayload('1.2.0')));

  const resp = await sendMessage({ type: 'CHECK_UPDATES' });
  assert.equal(resp.success, true);
  assert.equal(resp.status.updateAvailable, true);
  assert.equal(fetchCalls.length, 1);

  h.tabsCreated.length = 0;
  await fireClick('mooc-reminder:update:1.2.0');
  assert.equal(h.tabsCreated.length, 1);
  assert.equal(
    h.tabsCreated[0].url,
    'https://github.com/furina061006/MOOC_reminder/releases/download/v1.2.0/mooc-reminder-v1.2.0.zip'
  );
});

test('the update notification click never opens a non-github URL', async () => {
  arrangeUpdateCheck({});
  h.storageData.set('update_status', {
    currentVersion: '1.0.0', latestVersion: '1.2.0', updateAvailable: true,
    downloadUrl: 'https://evil.example.com/payload.zip', releaseUrl: 'https://evil.example.com/'
  });

  h.tabsCreated.length = 0;
  await fireClick('mooc-reminder:update:1.2.0');

  assert.equal(h.tabsCreated.length, 1);
  assert.equal(h.tabsCreated[0].url, 'https://github.com/furina061006/MOOC_reminder/releases');
});

test('GET_UPDATE_STATUS reports the running version without a network call', async () => {
  arrangeUpdateCheck({});
  const resp = await sendMessage({ type: 'GET_UPDATE_STATUS' });
  assert.equal(resp.success, true);
  assert.equal(resp.currentVersion, '1.0.0');
  assert.equal(fetchCalls.length, 0, 'rendering the options page must not hit the network');
});

test('检查失败时保留「最新版本」，但「有更新」按当前运行版本重算（不再照抄旧结论）', async () => {
  // 真机第二次截图（2026-09-22 00:15）：已经跑在 1.1.0 上，点「检查更新」时那次请求失败了，
  // 旧代码把上次（当时运行 1.0.0）算出的 updateAvailable=true 原样搬过来 → 页面显示
  // 「当前版本 v1.1.0 / 最新版本 v1.1.0 / 发现新版本 v1.1.0」。最新版本是客观事实要保留，
  // 「是否有更新」必须按当前版本重算。
  arrangeUpdateCheck({ autoCheckUpdates: true });
  setFetchResponder(async () => { throw new Error('offline (test stub)'); }); // 这次检查失败
  h.storageData.set('update_status', {
    currentVersion: '1.0.0', latestVersion: '1.1.0', updateAvailable: true,
    downloadUrl: 'https://github.com/furina061006/MOOC_reminder/releases/download/v1.1.0/mooc-reminder-v1.1.0.zip',
    releaseUrl: 'https://github.com/furina061006/MOOC_reminder/releases/tag/v1.1.0',
    checkedAt: '2026-09-22T00:13:41.000Z', error: null, notifiedVersion: '1.1.0'
  });

  const original = globalThis.chrome.runtime.getManifest;
  globalThis.chrome.runtime.getManifest = () => ({ version: '1.1.0' });
  let resp;
  try {
    resp = await sendMessage({ type: 'CHECK_UPDATES' }); // 默认 fetch 抛错 = 这次检查失败
  } finally {
    globalThis.chrome.runtime.getManifest = original;
  }

  assert.equal(resp.status.currentVersion, '1.1.0');
  assert.equal(resp.status.latestVersion, '1.1.0', '上次成功拿到的「最新版本」要保留，不能清空');
  assert.equal(resp.status.updateAvailable, false, '已经装上了，不能因为这次失败就继续喊「有新版本」');
  assert.ok(resp.status.error, '失败原因必须写进 status，设置页才有的可显示');
  assert.equal(h.notificationsCreated.size, 0, '一个已经不新的版本不该弹通知');
  assert.equal(h.storageData.get('update_status').updateAvailable, false, '写回 storage 的也必须是重算后的结论');
});

test('检查失败不会丢掉仍然成立的更新提示（保留上次结果的本意）', async () => {
  arrangeUpdateCheck({ autoCheckUpdates: true });
  setFetchResponder(async () => { throw new Error('offline (test stub)'); }); // 仍旧失败
  h.storageData.set('update_status', {
    currentVersion: '1.0.0', latestVersion: '1.2.0', updateAvailable: true,
    checkedAt: '2026-09-22T00:13:41.000Z', error: null
  });

  const resp = await sendMessage({ type: 'CHECK_UPDATES' }); // 仍旧失败（离线桩）

  assert.equal(resp.status.updateAvailable, true, '运行版本仍是 1.0.0，1.2.0 确实更新 → 提示必须留下');
  assert.equal(resp.status.latestVersion, '1.2.0');
  assert.ok(resp.status.error, '同时如实记下这次没查成');
  assert.equal(h.notificationsCreated.size, 0, '失败的那一轮不弹通知（避免基于旧数据打扰用户）');
});

test('重新加载到新版本后，设置页不再显示「当前版本还是旧的 + 有新版本」', async () => {
  // 真机现象（2026-09-22）：装着 1.1.0 却看到「当前版本 v1.0.0 / 发现新版本 v1.1.0」。
  // 快照是上一次检查（当时运行 1.0.0）写的，而重新加载后 12h 的 tick 未必马上跑。
  arrangeUpdateCheck({});
  h.storageData.set('update_status', {
    currentVersion: '1.0.0', latestVersion: '1.1.0', updateAvailable: true,
    downloadUrl: 'https://github.com/furina061006/MOOC_reminder/releases/download/v1.1.0/mooc-reminder-v1.1.0.zip',
    releaseUrl: 'https://github.com/furina061006/MOOC_reminder/releases/tag/v1.1.0',
    checkedAt: '2026-09-22T00:13:41.000Z', error: null, notifiedVersion: '1.1.0'
  });

  const original = globalThis.chrome.runtime.getManifest;
  globalThis.chrome.runtime.getManifest = () => ({ version: '1.1.0' });
  let resp;
  try {
    resp = await sendMessage({ type: 'GET_UPDATE_STATUS' });
  } finally {
    globalThis.chrome.runtime.getManifest = original;
  }

  assert.equal(resp.currentVersion, '1.1.0', '响应里的当前版本 = 正在运行的实例');
  assert.equal(resp.status.currentVersion, '1.1.0', '缓存快照也要对齐到运行版本，否则页面仍显示 v1.0.0');
  assert.equal(resp.status.updateAvailable, false, '装上了就不该再提示「发现新版本」');
  assert.equal(resp.status.latestVersion, '1.1.0', '最新版本 / 上次检查时间这些客观事实保留');
  assert.equal(resp.status.checkedAt, '2026-09-22T00:13:41.000Z');
  assert.equal(fetchCalls.length, 0, '对齐是纯计算，不该联网');
  assert.equal(h.storageData.get('update_status').updateAvailable, true,
    '只在读取时对齐，不额外写 storage（真正的检查会自己刷新快照）');
});

// ── SPOC split across two terms (backlog: 老师新增的「线上学习任务」抓不到) ──
//
// Real data captured 2026-09 from 模拟电子技术基础 (NEU-1486374162):
//   route term 1488279445 → 2 chapters: 线上学习任务 (3 quizs) + 翻转课堂 (1 homework)
//   active/source term 1488001444 → the 10 source chapters (第一章 测验 …)
// The page renders both groups side by side; the extension fetched only the active
// term, so the teacher's additions never arrived.

const SOURCE_TERM = '1488001444';
const ROUTE_TERM = '1488279445';
const MODE_SPOC = {
  courseId: 'NEU-1486374162',
  termId: ROUTE_TERM,
  activeTermId: SOURCE_TERM,
  courseName: '模拟电子技术基础',
  courseType: 'spoc',
  pageUrl: 'https://www.icourse163.org/spoc/learn/NEU-1486374162?tid=' + ROUTE_TERM + '#/learn/quiz'
};

const chapterDto = (chapters) => ({ result: { mocTermDto: { chapters } } });
const sourceChapters = [{
  id: 1252590041, name: '第一章 半导体二极管、三极管和场效应管(第二部分)', type: 'chapter',
  lessons: [{ id: 11, name: '1.1', type: 'lesson', units: [
    { id: 1278666208, name: '第一章 测验', contentType: 2, test: { deadline: 1797502200000, totalScore: 35 } }
  ] }]
}];
const teacherChapters = [
  {
    id: 9001, name: '线上学习任务', type: 'chapter',
    quizs: [
      { id: 1279275088, name: '“关于Multisim和场效应管的学习” 对应的测试（做这个）', contentType: 2, test: { deadline: 1795966200000, totalScore: 12 } },
      { id: 1279274323, name: '“图解分析法和计算分析法1”对应测试', contentType: 2, test: { deadline: 1795966200000 } },
      { id: 1279271405, name: '“关于Multisim和场效应管的学习” 对应的测试', contentType: 2, test: { deadline: 1795966200000 } }
    ]
  },
  {
    id: 9002, name: '二极管应用仿真设计（翻转课堂）', type: 'chapter',
    homeworks: [
      { id: 1278916499, name: '二极管应用仿真设计', contentType: 3, test: { deadline: 1792942200000, type: 3 } }
    ]
  }
];

test('a SPOC course is refreshed for BOTH its route and active terms', async () => {
  h.tabMessages.length = 0;
  h.setTabMessageResponder(null);
  h.setTabUpdateResponder(null);
  h.storageData.delete('temporary_proxy_job');
  h.setTabsQuery([{ id: 77, lastAccessed: 5000 }]);
  seedCourses([MODE_SPOC]);
  h.storageData.set('last_sync', new Date(Date.now() - 60 * 60 * 1000).toISOString());

  await sendMessage({ type: 'PAGE_OPENED' });
  await new Promise(r => setTimeout(r, 1500));

  const batch = h.tabMessages.find(t => t.msg && t.msg.type === 'BATCH_API_FETCH');
  assert.ok(batch, 'expected a BATCH_API_FETCH');
  const mine = batch.msg.courses.filter(c => c.courseId === 'NEU-1486374162');
  assert.deepEqual(mine.map(c => c.termId).sort(), [SOURCE_TERM, ROUTE_TERM].sort(),
    'both the source term and the teacher-content route term must be fetched');
  for (const c of mine) assert.equal(c.courseType, 'spoc');
});

test('a non-SPOC course still yields exactly one batch entry', async () => {
  h.tabMessages.length = 0;
  h.setTabMessageResponder(null);
  h.storageData.delete('temporary_proxy_job');
  h.setTabsQuery([{ id: 78, lastAccessed: 5000 }]);
  seedCourses([{ courseId: 'BIT-268001', termId: '1460270441', courseName: '数据结构', courseType: 'mooc' }]);
  h.storageData.set('last_sync', new Date(Date.now() - 60 * 60 * 1000).toISOString());

  await sendMessage({ type: 'PAGE_OPENED' });
  await new Promise(r => setTimeout(r, 1500));

  const batch = h.tabMessages.find(t => t.msg && t.msg.type === 'BATCH_API_FETCH');
  assert.ok(batch);
  assert.equal(batch.msg.courses.filter(c => c.courseId === 'BIT-268001').length, 1);
});

test('a clobbered course.termId is recovered from the frozen pageUrl tid', async () => {
  h.tabMessages.length = 0;
  h.setTabMessageResponder(null);
  h.storageData.delete('temporary_proxy_job');
  h.setTabsQuery([{ id: 79, lastAccessed: 5000 }]);
  // Older builds overwrote course.termId with the API id; pageUrl still knows the
  // route term the user actually opened.
  seedCourses([Object.assign({}, MODE_SPOC, { termId: SOURCE_TERM })]);
  h.storageData.set('last_sync', new Date(Date.now() - 60 * 60 * 1000).toISOString());

  await sendMessage({ type: 'PAGE_OPENED' });
  await new Promise(r => setTimeout(r, 1500));

  const batch = h.tabMessages.find(t => t.msg && t.msg.type === 'BATCH_API_FETCH');
  assert.ok(batch);
  const terms = batch.msg.courses.filter(c => c.courseId === 'NEU-1486374162').map(c => c.termId).sort();
  assert.deepEqual(terms, [SOURCE_TERM, ROUTE_TERM].sort());
});

test('teacher content from the route term lands beside the source content', async () => {
  h.storageData.set('homework_items', []);
  h.storageData.delete('dismissed_completed_uids');
  seedCourses([MODE_SPOC]);

  const source = await sendMessage({
    type: 'COURSE_API_DATA',
    course: { courseId: 'NEU-1486374162', termId: SOURCE_TERM, courseName: '模拟电子技术基础', schoolName: '', courseType: 'spoc' },
    rawData: chapterDto(sourceChapters)
  });
  const teacher = await sendMessage({
    type: 'COURSE_API_DATA',
    course: { courseId: 'NEU-1486374162', termId: ROUTE_TERM, courseName: '模拟电子技术基础', schoolName: '', courseType: 'spoc' },
    rawData: chapterDto(teacherChapters)
  });

  assert.equal(source.itemCount, 1);
  assert.equal(teacher.itemCount, 4);

  const items = storedItems();
  assert.equal(items.length, 5, 'no item from either term may be dropped or duplicated');
  assert.deepEqual(items.map(i => i.title).sort(), [
    '“关于Multisim和场效应管的学习” 对应的测试',
    '“关于Multisim和场效应管的学习” 对应的测试（做这个）',
    '“图解分析法和计算分析法1”对应测试',
    '二极管应用仿真设计',
    '第一章 测验'
  ].sort());

  // Teacher items are keyed by the ROUTE term, so their UIDs cannot collide with
  // the source term's items.
  const teacherItem = items.find(i => i.title === '二极管应用仿真设计');
  assert.equal(teacherItem.termId, ROUTE_TERM);
  assert.ok(teacherItem.uid.includes('tid' + ROUTE_TERM));
});

// ── stale learn tabs (backlog: 开多个课程页面时 popup 抓取不到) ──────────────
//
// Reloading an extension never injects content scripts into tabs that are already
// open, so their chrome.tabs.sendMessage rejects with "Receiving end does not
// exist". The scrape used to target a single tab and abort on that, which left the
// popup empty and told the user to log in even though course pages were open.

const NO_RECEIVER = new Error('Could not establish connection. Receiving end does not exist.');

test('a stale learn tab is skipped in favour of one that answers', async () => {
  h.tabMessages.length = 0;
  h.tabUpdateResponder = null;
  h.setTabUpdateResponder(null);
  h.storageData.delete('temporary_proxy_job');
  seedCourses([{ courseId: 'BIT-100', termId: '101', courseName: '普通课程', courseType: 'mooc' }]);
  h.storageData.set('last_sync', new Date(Date.now() - 60 * 60 * 1000).toISOString());
  // 11 is the most recently used tab but has no content script.
  h.setTabsQuery([
    { id: 11, lastAccessed: 9000 },
    { id: 22, lastAccessed: 1000 }
  ]);
  const answered = [];
  h.setTabMessageResponder(async (tabId, msg) => {
    if (msg && msg.type === 'BATCH_API_FETCH') {
      if (tabId === 11) throw NO_RECEIVER;
      answered.push(tabId);
      h.storageData.set('last_sync', new Date().toISOString());
      return [{ courseId: 'BIT-100' }];
    }
    return true;
  });

  const res = await sendMessage({ type: 'PAGE_OPENED' });
  assert.equal(res.refreshTriggered, true);
  await waitFor(() => answered.length > 0);

  const targets = h.tabMessages.filter(t => t.msg && t.msg.type === 'BATCH_API_FETCH').map(t => t.tabId);
  assert.deepEqual(targets, [11, 22], 'the stale tab is tried first, then the one that can serve');
  assert.equal(answered[0], 22);
});

test('when every learn tab is stale the temporary proxy is used instead', async () => {
  h.tabCreateRequests.length = 0;
  h.tabsCreated.length = 0;
  h.tabsUpdated.length = 0;
  h.tabMessages.length = 0;
  h.storageData.delete('temporary_proxy_job');
  h.alarmsCreated.delete('temporary-proxy-timeout');
  h.setTabMessageResponder(null);
  h.setTabUpdateResponder(null);
  seedCourses([{ courseId: 'BIT-100', termId: '101', courseName: '普通课程', courseType: 'mooc' }]);
  h.storageData.set('last_sync', new Date(Date.now() - 60 * 60 * 1000).toISOString());
  h.setTabsQuery([{ id: 44, lastAccessed: 9000 }]);
  h.setTabMessageResponder(async (tabId, msg) => {
    if (msg && msg.type === 'BATCH_API_FETCH' && tabId === 44) throw NO_RECEIVER;
    return true;
  });

  await sendMessage({ type: 'PAGE_OPENED' });
  await waitFor(() => h.tabsCreated.length === 1 && !!h.storageData.get('temporary_proxy_job'));

  // The proxy tab is created fresh, so it always receives the content script.
  assert.equal(h.tabCreateRequests[0].url, 'about:blank');
  assert.equal(h.storageData.get('temporary_proxy_job').phase, 'waiting_ready');

  // Clean up: a live job is remembered in the SW, and a later PAGE_OPENED would be
  // claimed by the proxy path instead of taking the normal refresh route. The
  // tab-removed listener is fire-and-forget, so wait for its async cleanup.
  await fireTabRemoved(h.tabsCreated[0].id);
  await waitFor(() => h.storageData.get('temporary_proxy_job') == null);
});

test('a genuine batch failure is not masked by trying other tabs', async () => {
  // The flip side of the liveness probe: once a page HAS answered, a failure while
  // serving the batch is a real error and must surface instead of being retried on
  // every other tab (which would multiply the same failing API calls).
  h.tabMessages.length = 0;
  h.storageData.delete('temporary_proxy_job');
  seedCourses([{ courseId: 'BIT-100', termId: '101', courseName: '普通课程', courseType: 'mooc' }]);
  h.setTabsQuery([
    { id: 55, lastAccessed: 9000 },
    { id: 66, lastAccessed: 1000 }
  ]);
  h.setTabMessageResponder(async (tabId, msg) => {
    if (msg && msg.type === 'BATCH_API_FETCH') throw new Error('MOOC proxy returned no course data');
    return true;
  });

  const result = await sendMessage({ type: 'TRIGGER_SCRAPE' });

  assert.equal(result.success, false);
  assert.match(result.error, /returned no course data/);
  const targets = h.tabMessages.filter(t => t.msg && t.msg.type === 'BATCH_API_FETCH').map(t => t.tabId);
  assert.deepEqual(targets, [55], 'a real error does not advance to the next tab');
  assert.equal(h.storageData.get('temporary_proxy_job'), undefined, 'and no proxy is created for a real error');
});

// ── tracked-course list: ignore / delete (backlog: 设置页课程列表) ──────────

test('GET_COURSE_LIST reports tracked courses with counts and ignored ids', async () => {
  seedCourses([
    { courseId: 'BIT-1', termId: '11', courseName: '数据结构', courseType: 'mooc' },
    { courseId: 'NEU-2', termId: '22', activeTermId: '33', courseName: '大学物理', courseType: 'spoc' },
    { courseId: 'manual', termId: 'manual', courseName: '手动提醒', courseType: 'manual' }
  ]);
  h.storageData.set('homework_items', [
    { uid: 'BIT-1_tid11_ch_le_hw1', courseId: 'BIT-1', termId: '11', title: 'A', checkedOff: false },
    { uid: 'BIT-1_tid11_ch_le_hw2', courseId: 'BIT-1', termId: '11', title: 'B', checkedOff: true },
    { uid: 'NEU-2_tid33_ch_le_hw3', courseId: 'NEU-2', termId: '33', title: 'C', checkedOff: false }
  ]);
  h.storageData.set('user_settings', { ignoredCourseIds: ['NEU-2'] });

  const resp = await sendMessage({ type: 'GET_COURSE_LIST' });

  assert.equal(resp.success, true);
  assert.deepEqual(resp.ignoredCourseIds, ['NEU-2']);
  const byId = new Map(resp.courses.map(c => [c.courseId, c]));
  assert.ok(!byId.has('manual'), 'the manual pseudo-course is not a tracked course');
  assert.equal(byId.get('BIT-1').itemCount, 2);
  assert.equal(byId.get('BIT-1').unfinishedCount, 1);
  assert.equal(byId.get('NEU-2').courseType, 'spoc', 'activeTermId proves SPOC');
  assert.equal(byId.get('NEU-2').itemCount, 1);
});

test('an ignored course is dropped from the refresh batch and the badge', async () => {
  h.tabMessages.length = 0;
  h.setTabMessageResponder(null);
  h.setTabUpdateResponder(null);
  h.storageData.delete('temporary_proxy_job');
  h.setTabsQuery([{ id: 91, lastAccessed: 5000 }]);
  seedCourses([
    { courseId: 'BIT-1', termId: '11', courseName: '数据结构', courseType: 'mooc' },
    { courseId: 'NEU-9', termId: '99', courseName: '不想要的课', courseType: 'mooc' }
  ]);
  h.storageData.set('homework_items', [
    { uid: 'BIT-1_tid11_ch_le_hw1', courseId: 'BIT-1', termId: '11', title: 'A', checkedOff: false, deadline: null },
    { uid: 'NEU-9_tid99_ch_le_hw1', courseId: 'NEU-9', termId: '99', title: 'B', checkedOff: false, deadline: null }
  ]);
  h.storageData.set('last_sync', new Date(Date.now() - 60 * 60 * 1000).toISOString());

  const toggled = await sendMessage({ type: 'TOGGLE_COURSE_IGNORE', courseId: 'NEU-9', ignored: true });
  assert.equal(toggled.success, true);
  assert.equal(toggled.ignored, true);

  await fireAlarm('badge-refresh');
  assert.equal(h.badge.text, '1', 'an ignored course must not count towards the badge');

  await sendMessage({ type: 'PAGE_OPENED' });
  await waitFor(() => h.tabMessages.some(t => t.msg && t.msg.type === 'BATCH_API_FETCH'));
  const batch = h.tabMessages.find(t => t.msg && t.msg.type === 'BATCH_API_FETCH');
  assert.ok(batch);
  assert.deepEqual(batch.msg.courses.map(c => c.courseId), ['BIT-1'],
    'an ignored course must not cost an API call');
});

test('ignoring a course is reversible', async () => {
  h.storageData.set('user_settings', { ignoredCourseIds: ['BIT-1'] });
  const off = await sendMessage({ type: 'TOGGLE_COURSE_IGNORE', courseId: 'BIT-1', ignored: false });
  assert.equal(off.ignored, false);
  assert.deepEqual(h.storageData.get('user_settings').ignoredCourseIds, []);
});

test('DELETE_COURSE removes the course, its items and its tombstones', async () => {
  seedCourses([
    { courseId: 'BIT-1', termId: '11', courseName: '数据结构', courseType: 'mooc' },
    { courseId: 'NEU-9', termId: '99', courseName: '不想要的课', courseType: 'mooc' }
  ]);
  h.storageData.set('homework_items', [
    { uid: 'BIT-1_tid11_ch_le_hw1', courseId: 'BIT-1', termId: '11', title: 'A', checkedOff: false },
    { uid: 'NEU-9_tid99_ch_le_hw1', courseId: 'NEU-9', termId: '99', title: 'B', checkedOff: true }
  ]);
  h.storageData.set('dismissed_completed_uids', ['BIT-1_tid11_ch_le_hwX', 'NEU-9_tid99_ch_le_hw1']);

  const resp = await sendMessage({ type: 'DELETE_COURSE', courseId: 'NEU-9' });

  assert.equal(resp.success, true);
  assert.deepEqual(h.storageData.get('courses').map(c => c.courseId), ['BIT-1']);
  assert.deepEqual(storedItems().map(i => i.courseId), ['BIT-1']);
  assert.deepEqual(h.storageData.get('dismissed_completed_uids'), ['BIT-1_tid11_ch_le_hwX'],
    'only the deleted course tombstones are dropped');
});

// ── 互评完成检测（MocEvaluateBean.getEvaluateStatus）────────────────────────

const EVAL_DWR_DONE =
  "//#DWR-INSERT\n//#DWR-REPLY\ndwr.engine._remoteHandleCallback('1','0'," +
  '{evaluateEnd:1791819000000,evaluateStart:1790636400000,evaluatorId:1000000100,' +
  'stepEvaluated:true,stepSelfEvaluated:true,stepSubmitted:true,stepTrained:false,' +
  'testEnd:1790609400000,testId:1258596664,testStart:1789858839384});\n';
const EVAL_DWR_INCOMPLETE =
  "//#DWR-INSERT\n//#DWR-REPLY\ndwr.engine._remoteHandleCallback('1','0'," +
  '{evaluateEnd:1791819000000,evaluateStart:1790636400000,evaluatorId:1000000100,' +
  'stepEvaluated:true,stepSelfEvaluated:false,stepSubmitted:true,stepTrained:false});\n';

function peerReviewPayload(testId = 1258596664) {
  const now = Date.now();
  return {
    result: {
      mocTermDto: {
        chapters: [{
          id: 9, name: '第9章', type: 'chapter',
          lessons: [{
            id: 91, name: '9.1', type: 'lesson',
            units: [{
              id: 1278580804, name: '第九周 单元作业', contentType: 3,
              usedTryCount: 1, enableEvaluation: true, scorePubStatus: 0,
              evaluateStart: now - 60000, evaluateEnd: now + 86400000,
              test: {
                id: testId, type: 3, deadline: now - 3600000,
                usedTryCount: 1, enableEvaluation: true, scorePubStatus: 0,
                evaluateStart: now - 60000, evaluateEnd: now + 86400000
              }
            }]
          }]
        }]
      }
    }
  };
}

function seedPeerReviewCourse(courseId = 'NEU-777') {
  const course = { courseId, termId: '777', courseName: '大学物理', schoolName: '', courseType: 'spoc' };
  seedCourses([course]);
  h.storageData.set('homework_items', []);
  h.storageData.delete('dismissed_completed_uids');
  h.setTabMessageResponder(null);
  h.setCookieGetResponder(async () => null);
  return course;
}

const EVAL_DWR_PATH = 'MocEvaluateBean.getEvaluateStatus.dwr';

function textResponse(text) {
  return { ok: true, status: 200, text: async () => text };
}

function installDwrResponder(dwrText, pageHtml = '') {
  const calls = [];
  setFetchResponder(async (url, options) => {
    if (url.includes(EVAL_DWR_PATH)) {
      calls.push({ url, options });
      return textResponse(dwrText);
    }
    if (pageHtml) return textResponse(pageHtml);
    throw new Error('unexpected fetch: ' + url);
  });
  return calls;
}

test('COURSE_API_DATA 查询 DWR 并把互评+自评完成的作业标记为自动完成', async () => {
  const course = seedPeerReviewCourse();
  h.setCookieGetResponder(async () => ({ value: '1000000100#|#1' }));
  const dwrCalls = installDwrResponder(EVAL_DWR_DONE);

  const res = await sendMessage(
    { type: 'COURSE_API_DATA', course, rawData: peerReviewPayload() },
    { tab: { id: 77 } }
  );

  assert.equal(res.success, true);
  assert.equal(res.itemCount, 1);
  const cookieCall = h.cookieGetCalls[h.cookieGetCalls.length - 1];
  assert.equal(cookieCall.name, 'NETEASE_WDA_UID');
  assert.equal(dwrCalls.length, 1);
  assert.match(dwrCalls[0].url, new RegExp(EVAL_DWR_PATH.replace(/\./g, '\\.') + '$'));
  assert.equal(dwrCalls[0].options.method, 'POST');
  assert.equal(dwrCalls[0].options.headers.Origin, 'https://www.icourse163.org',
    '缺少课程站 Origin 时 icourse163 DWR 会返回 403');
  assert.match(dwrCalls[0].options.body, /c0-param0=NUMBER:1258596664/);
  assert.match(dwrCalls[0].options.body, /c0-param1=NUMBER:1000000100/);
  assert.match(dwrCalls[0].options.body, /batchId=\d+/);

  const item = storedItems()[0];
  assert.equal(item.checkedOff, true);
  assert.equal(item.autoDetectedCompleted, true);
  assert.equal(item.completionReason, 'auto');
  assert.equal(item.status, 'completed');
  assert.equal(item.peerReviewDone, true);
  assert.equal(item.apiCompleted, false, '互评完成不应冒充 API 完成标记');
});

test('COURSE_API_DATA 在 DWR 明确返回未完成时保持未完成', async () => {
  const course = seedPeerReviewCourse();
  h.setCookieGetResponder(async () => ({ value: '1000000100#|#1' }));
  installDwrResponder(EVAL_DWR_INCOMPLETE);

  const res = await sendMessage(
    { type: 'COURSE_API_DATA', course, rawData: peerReviewPayload() },
    { tab: { id: 78 } }
  );

  assert.equal(res.success, true);
  const item = storedItems()[0];
  assert.equal(item.checkedOff, false);
  assert.equal(item.peerReviewDone, false);
  assert.equal(item.peerReviewStatus, undefined);
});

test('COURSE_API_DATA 在拿不到 userId 时不发起 DWR 查询并保持未知状态', async () => {
  const course = seedPeerReviewCourse();
  const dwrCalls = installDwrResponder(EVAL_DWR_DONE, '<html>no user</html>');

  const res = await sendMessage(
    { type: 'COURSE_API_DATA', course, rawData: peerReviewPayload() },
    { tab: { id: 79 } }
  );

  assert.equal(res.success, true);
  assert.equal(dwrCalls.length, 0);
  const item = storedItems()[0];
  assert.equal(item.checkedOff, false);
  assert.equal(item.peerReviewDone, undefined);
});

test('COURSE_API_DATA 在 Cookie 缺失时直接抓取课程页 HTML 解析 userId', async () => {
  const course = seedPeerReviewCourse();
  const dwrCalls = installDwrResponder(
    EVAL_DWR_DONE,
    'window.webUser = { id:"1000000200", nickName:"测试" };'
  );

  await sendMessage(
    { type: 'COURSE_API_DATA', course, rawData: peerReviewPayload() },
    { tab: { id: 80 } }
  );

  assert.equal(dwrCalls.length, 1);
  assert.match(dwrCalls[0].options.body, /c0-param1=NUMBER:1000000200/);
  assert.equal(storedItems()[0].checkedOff, true);
});

test('已确认的互评完成状态在后续查询失败时不被回退', async () => {
  const course = seedPeerReviewCourse();
  h.setCookieGetResponder(async () => ({ value: '1000000100#|#1' }));
  installDwrResponder(EVAL_DWR_DONE);
  await sendMessage(
    { type: 'COURSE_API_DATA', course, rawData: peerReviewPayload() },
    { tab: { id: 81 } }
  );
  assert.equal(storedItems()[0].checkedOff, true);

  // 第二次同步：Cookie 没了，也拿不到页面 userId → 本次查询无结果
  h.setCookieGetResponder(async () => null);
  installDwrResponder(EVAL_DWR_DONE, '<html></html>');
  await sendMessage(
    { type: 'COURSE_API_DATA', course, rawData: peerReviewPayload() },
    { tab: { id: 81 } }
  );

  const item = storedItems()[0];
  assert.equal(item.checkedOff, true);
  assert.equal(item.autoDetectedCompleted, true);
  assert.equal(item.status, 'completed');
  assert.equal(item.peerReviewDone, true);
});

test('DWR 明确返回互评未完成时允许从已完成回退为未完成', async () => {
  const course = seedPeerReviewCourse();
  h.setCookieGetResponder(async () => ({ value: '1000000100#|#1' }));
  installDwrResponder(EVAL_DWR_DONE);
  await sendMessage(
    { type: 'COURSE_API_DATA', course, rawData: peerReviewPayload() },
    { tab: { id: 82 } }
  );
  assert.equal(storedItems()[0].checkedOff, true);

  installDwrResponder(EVAL_DWR_INCOMPLETE);
  await sendMessage(
    { type: 'COURSE_API_DATA', course, rawData: peerReviewPayload() },
    { tab: { id: 82 } }
  );

  const item = storedItems()[0];
  assert.equal(item.peerReviewDone, false);
  assert.equal(item.checkedOff, false);
  assert.equal(item.autoDetectedCompleted, false);
  assert.equal(item.status, 'unfinished');
});

test('COURSE_API_DATA 使用内容脚本上报的 userId 查询 DWR', async () => {
  const course = seedPeerReviewCourse();
  h.setCookieGetResponder(async () => null);
  const dwrCalls = installDwrResponder(EVAL_DWR_DONE);

  const res = await sendMessage(
    {
      type: 'COURSE_API_DATA',
      course,
      rawData: peerReviewPayload(),
      userId: '1000000100'
    },
    { tab: { id: 84 } }
  );

  assert.equal(res.success, true);
  assert.equal(dwrCalls.length, 1, 'valid page userId must skip the HTML fallback');
  assert.match(dwrCalls[0].options.body, /c0-param1=NUMBER:1000000100/);
  assert.equal(storedItems()[0].peerReviewDone, true);
  assert.equal(storedItems()[0].checkedOff, true);
});

test('COURSE_API_DATA 优先通过内容脚本页面代理查询 DWR', async () => {
  // 2027-01-01 Quark: SW direct fetch produced no usable DWR result. The sender
  // page is same-origin with the course site, so prefer its fetch.
  const course = seedPeerReviewCourse();
  h.setCookieGetResponder(async () => null);
  const proxyCalls = [];
  const directCalls = [];
  h.setTabMessageResponder(async (tabId, msg) => {
    if (msg && msg.type === 'EVALUATE_DWR_FETCH') {
      proxyCalls.push({ tabId, msg });
      return { success: true, status: 200, text: EVAL_DWR_DONE };
    }
    return true;
  });
  setFetchResponder(async (url) => {
    directCalls.push(String(url));
    throw new Error('SW direct DWR fetch should not be used when the page proxy works');
  });
  try {
    const res = await sendMessage(
      {
        type: 'COURSE_API_DATA',
        course,
        rawData: peerReviewPayload(),
        userId: '1000000100'
      },
      { tab: { id: 84 } }
    );

    assert.equal(res.success, true);
    assert.equal(proxyCalls.length, 1);
    assert.equal(proxyCalls[0].tabId, 84);
    assert.equal(
      proxyCalls[0].msg.url,
      'https://www.icourse163.org/dwr/call/plaincall/MocEvaluateBean.getEvaluateStatus.dwr'
    );
    assert.match(proxyCalls[0].msg.body, /c0-param0=NUMBER:1258596664/);
    assert.match(proxyCalls[0].msg.body, /c0-param1=NUMBER:1000000100/);
    assert.equal(directCalls.length, 0);
    assert.equal(storedItems()[0].peerReviewDone, true);
    assert.equal(storedItems()[0].checkedOff, true);
  } finally {
    h.setTabMessageResponder(null);
    setFetchResponder(async () => { throw new Error('offline (test stub)'); });
  }
});

test('COURSE_API_DATA 在 Cookie 缺失时从个人中心链接解析 userId', async () => {
  const course = seedPeerReviewCourse();
  h.setCookieGetResponder(async () => null);
  const dwrCalls = installDwrResponder(
    EVAL_DWR_DONE,
    '<a href="https://www.icourse163.org/home.htm?userId=1000000201#/home/course">个人中心</a>'
  );

  await sendMessage(
    { type: 'COURSE_API_DATA', course, rawData: peerReviewPayload() },
    { tab: { id: 85 } }
  );

  assert.equal(dwrCalls.length, 1);
  assert.match(dwrCalls[0].options.body, /c0-param1=NUMBER:1000000201/);
  assert.equal(storedItems()[0].checkedOff, true);
});

test('PAGE_SPOC_EXAMS marks a source-term SPOC exam submitted and survives DTO refresh', async () => {
  const course = {
    courseId: 'NEU-1486300165', termId: '1488061441',
    courseName: '大学物理（二）', schoolName: '东北大学', courseType: 'spoc'
  };
  seedCourses([course]);
  h.storageData.set('homework_items', []);
  h.storageData.delete('dismissed_completed_uids');
  h.setTabMessageResponder(null);
  h.setCookieGetResponder(async () => null);

  const deadline = new Date('2027-01-04T23:30:00').getTime();
  const payload = {
    result: { mocTermDto: { chapters: [{
      id: 1252506344, name: '期末考试', lessons: [],
      exam: {
        id: 1258596666, name: '慕课期末考试', contentType: 6, deadline,
        score: 40, totalScore: null, scorePubStatus: 2, usedTryCount: 0,
        examId: '1233325312'
      }
    }] } }
  };

  await sendMessage({ type: 'COURSE_API_DATA', course, rawData: payload }, { tab: { id: 86 } });
  let exam = storedItems().find(i => i.type === 'exam');
  assert.ok(exam);
  assert.equal(exam.checkedOff, false, 'the DTO has no usedTryCount for this exam');
  assert.equal('examSubmitted' in exam, false);

  const res = await sendMessage({
    type: 'PAGE_SPOC_EXAMS',
    courseId: course.courseId,
    termId: course.termId,
    exams: [{
      title: '慕课期末考试',
      statusText: '答案已成功提交！请耐心等待成绩公布',
      buttonText: '进入考试',
      buttonDisabled: true
    }]
  }, { tab: { id: 86 } });
  assert.equal(res.success, true);

  exam = storedItems().find(i => i.type === 'exam');
  assert.equal(exam.examSubmitted, true);
  assert.equal(exam.checkedOff, true);
  assert.equal(exam.autoDetectedCompleted, true);
  assert.equal(exam.status, 'completed');
  assert.equal(exam.completionReason, 'auto');

  // A later API refresh still cannot see the submission (usedTryCount 0, no
  // totalScore) but must not undo the DOM-confirmed completion.
  await sendMessage({ type: 'COURSE_API_DATA', course, rawData: payload }, { tab: { id: 86 } });
  exam = storedItems().find(i => i.type === 'exam');
  assert.equal(exam.examSubmitted, true);
  assert.equal(exam.checkedOff, true);
  assert.equal(exam.status, 'completed');
  assert.equal(exam.completionReason, 'auto');
});

test('PAGE_SPOC_EXAMS matches the route term and reads 有效提交次数 on the new card', async () => {
  const course = {
    courseId: 'NEU-1486374162', termId: '1488279445', activeTermId: '1488001444',
    courseName: '模拟电子技术基础', schoolName: '东北大学', courseType: 'spoc'
  };
  seedCourses([course]);
  h.storageData.set('homework_items', [{
    uid: 'NEU-1486374162_tid1488279445_ch1253331006_le_hw1259077203',
    courseId: course.courseId, termId: '1488279445', courseType: 'spoc',
    title: '期中考试', type: 'exam', deadline: '2026-11-05T21:59:00+08:00',
    checkedOff: false, manuallyCheckedOff: false, usedTryCount: 0,
    score: 56, scorePubStatus: 2, testId: '', examId: '1233693854',
    status: 'unfinished'
  }]);

  const res = await sendMessage({
    type: 'PAGE_SPOC_EXAMS',
    courseId: course.courseId,
    // Real SPOC page: source/real term is 1488001444 while the route shell is
    // 1488279445. The stored item is keyed on the route term.
    termId: '1488001444',
    routeTermId: '1488279445',
    exams: [{
      title: '期中考试',
      statusText: '',
      buttonText: '进入考试',
      buttonDisabled: false,
      validSubmissionText: '有效提交次数：1/1'
    }]
  }, { tab: { id: 87 } });
  assert.equal(res.success, true);

  const exam = storedItems().find(i => i.title === '期中考试');
  assert.equal(exam.examSubmitted, true);
  assert.equal(exam.examSubmittedSource, 'spoc-dom');
  assert.equal(exam.checkedOff, true);
  assert.equal(exam.autoDetectedCompleted, true);
  assert.equal(exam.status, 'completed');
});

test('次级去重分支同样保留已确认的互评完成状态', async () => {
  const course = seedPeerReviewCourse();
  h.storageData.set('homework_items', [{
    uid: 'legacy_uid',
    courseId: 'NEU-777', termId: '777', courseType: 'spoc',
    title: '第九周 单元作业', type: 'homework', deadline: null,
    status: 'completed', checkedOff: true, autoDetectedCompleted: true,
    completionReason: 'auto', peerReviewDone: true
  }]);
  installDwrResponder(EVAL_DWR_DONE, '<html></html>');

  await sendMessage(
    { type: 'COURSE_API_DATA', course, rawData: peerReviewPayload() },
    { tab: { id: 83 } }
  );

  const item = storedItems()[0];
  assert.equal(item.previousUid, 'legacy_uid');
  assert.equal(item.peerReviewDone, true);
  assert.equal(item.checkedOff, true);
  assert.equal(item.autoDetectedCompleted, true);
  assert.equal(item.status, 'completed');
});
