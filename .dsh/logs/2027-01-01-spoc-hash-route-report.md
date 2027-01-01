# SPOC 考试页 hash 切换后不补报

**日期**：2027-01-01  
**验证状态**：代码与单测已通过（`npm run validate`，219 tests）；真实浏览器待重载扩展后确认。

## 起因

用户贴出的最新日志：

```
PAGE_SPOC_EXAMS: 28 card(s) for NEU-1486300165 from https://www.icourse163.org/spoc/learn/NEU-1486300165?tid=1488212467#/learn/testlist | classified: 0 | updated: 0
```

课程是 SPOC 没错，但 URL 结尾是 `#/learn/testlist`，也就是左侧菜单的「测验与作业」，不是「考试」。`#/learn/testlist` 上只有 28 张作业/测验卡，没有考试卡，因此 `classified: 0` 完全符合预期。真正的考试页是 `#/learn/examlist`。

另外，两个栏目是同一页面的 hash 切换，不触发整页加载；之前的 content script 只在初始化 / 3 秒重试 / 批量 API / SW 探测时上报，切到「考试」后不会自动再读 DOM。

## 修复

- `src/content/main.js` 在 `init()` 末尾注册 `window.addEventListener('hashchange', ...)`：
  每次 hash 变化后 800ms 和 2500ms 各补报一次 `reportEmbeddedOutline()` 与 `reportSpocExamStatuses()`，等待新路由的 React/React Flight DOM 渲染；
- 复用已有的 in-flight Promise 与卡片证据缓存，重复触发不会反复展开同一张卡；
- 配合上一提交的自动展开折叠卡片，用户在左侧点「考试」即可自动识别，不必 F5。

## 验证

- `npm run validate`：219 tests 全部通过。
- 真实浏览器：重载扩展 → 进入任一门 SPOC 课程 → 左侧点「考试」→ 等 1~3 秒，观察 `PAGE_SPOC_EXAMS` 的 `from` 是否变为 `#/learn/examlist`，以及 `classified/updated`。

## 已知边界

- 只监听 `hashchange`；如果平台的菜单用 `history.pushState` 更新 hash 而不触发 hashchange，则仍需 F5 或弹窗刷新按钮触发。
- 每次 hashchange 后发两次补报；现在由 in-flight 和卡片缓存去重。
