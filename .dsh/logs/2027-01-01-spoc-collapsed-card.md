# 新版 SPOC 考试卡片折叠时不渲染提交次数

**日期**：2027-01-01  
**验证状态**：代码与单测已通过（`npm run validate`，219 tests）；真实浏览器待重载扩展并刷新考试列表页后确认。

## 起因

用户提供了模拟电子技术基础的考试列表页 URL
（`/spoc/learn/NEU-1486374162?tid=1488279445#/learn/examlist`）和完整 HTML。页面结构显示：

```html
<div id="j-new-exam-card">
  <div class="fIbzU" id="1253331006">
    <div class="_3Qk6i">
      <div class="_11abr">
        <div class="fBcjZ">期中考试</div>
        <div class="SoBJH">提交截止时间：2026-11-05 21:59</div>
      </div>
      <div class="EDY7U"><span class="r77A_">评分阶段</span>…</div>
    </div>
    <!-- 没有 _3bx3S / hxSoQ / 「有效提交次数」 -->
  </div>
</div>
```

同一门课的「源课程内容」旧卡片也只有一个「期末测试」标题，没有 `.j-status`。

用户此前发来的展开状态 HTML 里，同样的卡片在 `.fIbzU` 内多出：

```html
<div class="_3bx3S">
  <div class="hxSoQ"><div class="_1JB_J">有效提交次数：</div><div class="_3a4YB"><p>1/1</p></div></div>
  …
</div>
```

说明 React 卡片默认折叠时根本不渲染详情；上一版只读 DOM 文本，于是只能拿到空证据
（`classified: 0`），即使重载扩展并打开了考试页也检测不到。

## 修复

- **自动展开读取**（`src/content/main.js`）：
  - 在读取新版卡片前检查是否存在 `.hxSoQ` / 文本「有效提交次数」；
  - 缺失时只点击标题（`.fBcjZ`，不点「进入考试」）展开卡片，等待详情渲染（最多 2 秒）；
  - 读取完成后点标题恢复折叠；
  - 读到的 `statusText` / `有效提交次数` / 按钮信息按数字卡片 id 缓存在 content script 内存，供同页面 3 秒重试和周期探测复用，避免反复点击闪烁；
  - 类名变化时从 `.fBcjZ` 标题向上找最近的数字 id 容器。
- **不拖慢 SW 存活探测**：`REQUEST_COURSE_LINKS` 处理改为先 `sendResponse`，再异步补做 Flight / SPOC DOM 上报，避免展开等待超过 SW 的 1.5 秒页面探测上限。
- 两个触发点重叠时共用同一个进行中的 Promise（`spocReportInFlight`），防止同一卡片被双击。

## 验证

- `npm run validate`：219 tests 全部通过。
- 仍待真实浏览器确认：重载扩展 → 刷新考试列表页 → 等待 `PAGE_SPOC_EXAMS` 出现 → 检查 popup。

## 已知边界

- 自动展开依赖页面标题点击能展开 React 卡片；如果平台把展开改成 hover、路由或详情按需加载更久，需要再调整。
- 证据缓存只存在于当前 content script 生命周期；刷新页面后需要重新展开一次。
- 旧版 `.u-quizHwListItem` 的 `.j-status` 是服务端渲染的；如果某个旧版卡片折叠时也不渲染状态，另需为旧版增加展开逻辑。
