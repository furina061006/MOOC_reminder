# MOOC Reminder

> 中国大学MOOC 作业提醒助手 —— 再也不会漏交作业啦！

[![CI](https://github.com/furina061006/MOOC_reminder/actions/workflows/ci.yml/badge.svg)](https://github.com/furina061006/MOOC_reminder/actions/workflows/ci.yml)

打开[中国大学MOOC](https://www.icourse163.org/)做线上作业时，插件自动抓取「测验与作业」和「考试」板块的未完成项，在扩展图标上显示数量，点开就是清单。**无后端**：所有数据只存在你自己的浏览器里。适用于 Chrome、Edge、夸克等 Chromium 内核浏览器。

> [!TIP]
> 遇到问题或想提建议？→ **[新建 Issue](https://github.com/furina061006/MOOC_reminder/issues/new/choose)**<sub>（有模板，会问你要日志）</sub>。
> 在此之前请先做一次「在 `chrome://extensions` 重新加载扩展 **+** 刷新已打开的课程页面」——大部分「抓不到」都是漏了这一步，详见[常见问题](https://github.com/furina061006/MOOC_reminder/blob/main/docs/faq.md)。

## 下载与安装

1. 打开 [Releases 页面](https://github.com/furina061006/MOOC_reminder/releases/latest)，下载最新版的 `mooc-reminder-v*.zip` 并解压。
2. 打开浏览器扩展管理页 `chrome://extensions/`，开启右上角「开发者模式」。
3. 点击左上角「加载已解压的扩展」。
4. 选择解压出来的 `MOOC_reminder` 文件夹。
5. 确定启用后，回到浏览器主页面，点击右上角的拼图（拓展）图标，将本插件固定到工具栏，以便随时看到 `未完成` 和 `即将截止` 的作业数量。
  <img src="https://raw.githubusercontent.com/furina061006/MOOC_reminder/main/docs/images/extension.png" alt="插件固定" width="320">

> [!WARNING]
> 本插件未上架 Chrome 网上应用店，需通过「开发者模式」加载；也正因为如此，**Chrome 不会自动更新它**。
> 插件会在后台检查新版本并弹通知（默认每 12 小时一次，可在设置页关闭）。
> **升级时请把新版本解压后覆盖进原来那个 `MOOC_reminder` 文件夹，再到扩展管理页点「重新加载」**——
> 不要移除扩展，也不要解压到新文件夹再加载：扩展的作业数据按「加载路径」区分，换了文件夹就会看起来全部丢失。
> 细节见[常见问题 · 怎么更新插件](https://github.com/furina061006/MOOC_reminder/blob/main/docs/faq.md#怎么更新插件)。

## 使用方法

1. 登录[中国大学MOOC](https://www.icourse163.org/)。
2. 进入**个人中心**，然后点击进入**想要追踪的课程**。

   > [!IMPORTANT]
   > **第一次必须打开一次课程页面**——插件要靠它保存你的课程路由，光装好扩展是抓不到东西的。
   >
   > <img src="https://raw.githubusercontent.com/furina061006/MOOC_reminder/main/docs/images/course-page.png" alt="课程学习页" width="720">

3. 扩展图标上显示未完成数量，点击查看详细清单。

   <img src="https://raw.githubusercontent.com/furina061006/MOOC_reminder/main/docs/images/popup.png" alt="popup 页面" width="320">

4. 之后点 popup 里的刷新按钮可手动刷新；打开任意课程页也会自动刷新（30 分钟内不重复，另有 12 小时周期兜底）。
5. 完成状态自动检测；互评中的作业会自动查询互评与自评是否完成（查询不到时仍可手动确认）；新版普通课程考试按各子卷提交状态判定，旧版/新版 SPOC 考试会读取平台接口与考试卡片状态；其余情况仍可手动确认。

## 常用功能

- **图标直接显示未完成数量**：
  🔴 已过期 / 🟠 48 小时内 / 🔵 正常

- **按课程分组**:
  可按「未完成 / 已过期 / 已完成 / 全部」筛选，点条目直接跳到作业页

- **测验、作业与考试都自动检测完成状态**:
  互评中的作业会自动查询互评与自评是否完成；普通课程考试与旧版/新版 SPOC 考试都能自动检测提交状态，读不到明确状态时标「手动确认」

- ⏰ 多档截止提醒、📊 每日摘要、📅 日历导出（`.ics`）、📝 手动添加、🔕 课程静音、🧹 清理已完成
- ⚙️ 设置页可调检查间隔、提醒阈值、免打扰时段，并查看「错误报告」

完整清单与使用技巧 → [`docs/features.md`](https://github.com/furina061006/MOOC_reminder/blob/main/docs/features.md)

## 局限性

- **仅支持 PC 端浏览器**：插件依赖 Chromium 内核浏览器。
- **首次仍需载入课程页面**：插件依赖你已登录的页面保存课程路由；之后没有课程标签页时，会临时开一个非激活代理页去抓取。
- **仅支持中国大学MOOC**：不支持学堂在线、超星等其他平台。
- **不跨设备同步**：数据存在浏览器本地。
- **平台接口改版可能暂时失效**：抓取依赖 icourse163 的 API。
- **互评完成检测依赖平台页面接口**：互评中的作业会尝试调用平台内部接口判断互评+自评是否完成；接口改版、登录态异常或读不到用户 id 时会退回「手动确认」。
- **考试自动检测依赖新版学习页数据与 SPOC 接口/页面状态**：普通课程会读取平台页面内联数据中各子卷的提交状态，所有子卷都明确已提交才自动标记；SPOC 考试会读取平台接口与考试卡片上的提交状态；字段缺失或页面结构不匹配时仍标「手动确认」（成绩/提交状态仍正常检测）。

## 隐私说明

**所有作业、课程与设置数据都只留存在浏览器本地**，不向第三方服务器上传，也不收集任何个人信息；插件只在中国大学MOOC 页面运行。
抓取作业所需的请求只发给 `icourse163.org` 本身，使用你自己的登录态；唯一发往第三方的请求是向 GitHub 查一次新版版本号（可在设置页关闭），其中不含任何作业、课程或账号数据。

存了什么、要了哪些权限、怎么自己核实 → [`docs/privacy.md`](https://github.com/furina061006/MOOC_reminder/blob/main/docs/privacy.md)

## 反馈建议

**优先用 Issues**——可以搜到别人提过的问题，也能看到处理进度。模板会引导你附上插件版本、浏览器版本、`[MOOC Reminder]` 日志和诊断输出；信息给够通常一轮就能定位。

- 🐞 [Bug 报告](https://github.com/furina061006/MOOC_reminder/issues/new?template=bug_report.yml)
- 💡 [功能建议](https://github.com/furina061006/MOOC_reminder/issues/new?template=feature_request.yml)
- ✉️ 涉及个人账号信息、不方便公开讨论时：发邮件至 **[zemei.huang@foxmail.com](mailto:zemei.huang@foxmail.com)**
- 🛠 想改代码：[CONTRIBUTING.md](https://github.com/furina061006/MOOC_reminder/blob/main/CONTRIBUTING.md)

## 常见问题

- **作业一条都抓不到** → 多半漏了「重载扩展 **+** 刷新页面」这两步，或从没打开过课程页。
- **只有某一门课缺** → 那门课的页面被浏览器回收了：把它切到前台一次，再点刷新。
- **提醒没弹** → 检查系统通知权限、提醒阈值、免打扰时段，以及这门课是否被静音。

更多（怎么更新、换设备、数据在哪、支持哪些浏览器）→ [`docs/faq.md`](https://github.com/furina061006/MOOC_reminder/blob/main/docs/faq.md)

## 给开发者

- 项目事实的入口是 [`AGENTS.md`](https://github.com/furina061006/MOOC_reminder/blob/main/AGENTS.md)（红线 + 路由表），分主题的架构 / 平台 / SPOC / 不变量在 [`.dsh/agents/`](https://github.com/furina061006/MOOC_reminder/tree/main/.dsh/agents)。
- 动手前读 [`CONTRIBUTING.md`](https://github.com/furina061006/MOOC_reminder/blob/main/CONTRIBUTING.md)：本地怎么加载扩展、`npm run validate`、以及**不要把抓取产物提交上来**这条红线。
- 技术栈：Manifest V3 + 原生 JavaScript（零框架）；数据存 `chrome.storage.local`；内容脚本借页面登录态发起同源 XHR。
- 小注：本插件 99.99% 的代码贡献依靠 Vibe Coding（Claude Code / DeepSeek Harness + DeepSeek API）。

## 致谢

感谢 [@puresky271](https://github.com/puresky271) 贡献桌面通知、设置页、日历导出、SVG 图标系统与测试体系。
感谢 [@DIM0x](https://github.com/DIM0x) 贡献互评完成状态自动检测（[PR #17](https://github.com/furina061006/MOOC_reminder/pull/17)）。
完整名单与合并记录 → [`docs/contributors.md`](https://github.com/furina061006/MOOC_reminder/blob/main/docs/contributors.md)

## 许可证

[MIT](https://github.com/furina061006/MOOC_reminder/blob/main/LICENSE)
