# ChatGPT Finish Notifier v1.6.0

这是一个可在 Edge / Chrome 加载的 Manifest V3 浏览器扩展，用来监控 ChatGPT 网页端任务是否完成，并在任务完成后提醒用户。

本项目的目标很明确：当你同时打开多个 ChatGPT 标签页，其中某个标签页的 AI 回复或长任务完成时，即使该标签页在后台，也尽量可靠地通过 Windows/浏览器通知、提示音、标签页标题和页面内常驻横幅提醒你。

## 实现目标

1. **完成提醒**：ChatGPT 回复完成后自动提醒用户，不需要一直盯着网页。
2. **多标签页支持**：A/B/C 多个 ChatGPT 页面同时打开时，每个标签页独立判断自己的任务状态。
3. **减少误报**：长链路任务在“思考中 / 搜索中 / 分析中 / 调工具”时不能仅因为正文短暂停止变化就误报完成。
4. **减少漏报**：后台标签页被 Edge/Chrome 节流后，切回页面时仍能根据保存的 pending run 状态补发提醒。
5. **可诊断**：插件弹窗提供当前页和全部 ChatGPT 标签页的状态检测，便于定位是否是检测、通知、权限或浏览器策略问题。

## 功能列表

- Windows/浏览器桌面通知。
- 页面内提示音。
- 标签页标题短暂闪烁。
- ChatGPT 页面内常驻横幅，需要用户手动关闭。
- 系统通知常驻请求：通过 `requireInteraction` 请求 Edge/Windows 不自动收起通知。
- 点击通知返回对应的 ChatGPT 标签页。
- 扩展图标 badge：对应标签页完成后显示“完成”。
- 每条用户消息只提醒一次，降低长任务多阶段输出导致的重复提醒。
- “检测当前 ChatGPT 页面”。
- “检测所有 ChatGPT 标签页”。
- “用当前 AI 文本强制通知”，用于验证通知链路。

## 目录结构

```text
chatgpt-finish-notifier-v1.6.0/
├── manifest.json              # 扩展声明、权限、content script、background service worker
├── background.js              # 系统通知、通知点击聚焦标签页、badge 管理
├── content.js                 # 注入 ChatGPT 页面，负责状态机、DOM 监控、完成判定、页面提示
├── popup.html                 # 扩展弹窗 UI
├── popup.js                   # 弹窗设置、测试按钮、诊断按钮逻辑
├── icons/                     # 扩展图标
├── docs/
│   ├── ARCHITECTURE.md        # 架构、状态机、完成判定说明
│   ├── TROUBLESHOOTING.md     # 常见问题和诊断方法
│   └── RELEASE_NOTES.md       # v1.6.0 变更说明
└── README.md                  # 项目说明
```

## 核心实现方式

### 1. content.js：页面监控与状态机

`content.js` 注入到 `https://chatgpt.com/*` 和 `https://chat.openai.com/*` 页面。它负责：

- 使用 `MutationObserver` 监听 ChatGPT 页面 DOM 变化。
- 周期性扫描页面，避免后台标签页节流或 DOM 事件丢失造成漏判。
- 读取最新用户消息、最新 assistant 消息和会话 turn 数。
- 检测是否存在运行态信号，例如停止按钮、进度条、spinner、thinking/searching/analyzing/running 等状态文本。
- 检测完成证据，例如复制、朗读、赞/踩、重新生成、重试、分享、更多操作等 assistant 回复操作栏。
- 维护 pending run 状态机。
- 在满足完成条件后发送 `CHATGPT_FINISHED` 消息给 `background.js`。
- 直接在页面播放提示音、显示常驻横幅、闪烁标题。

### 2. pending run 状态机

插件不会简单地把“正文停止变化 3.5 秒”当成完成。v1.6.0 使用 pending run 状态机：

```text
空闲
  ↓ 用户发送消息 / 检测到运行态 / 检测到新 assistant 输出变化
待完成 pending run
  ↓ 运行态消失 + 输出稳定 + 出现完成证据
已完成，触发通知
  ↓ 记录已通知 runId，防止同一条用户消息重复提醒
结束
```

状态机会记录：

- 本轮用户消息指纹。
- 最新 AI 输出指纹。
- 输出最后变化时间。
- 是否见过运行态。
- 是否见过 assistant 输出变化。
- 是否已经通知。
- pending run 创建时间和最近更新时间。

### 3. 多标签页处理

每个 ChatGPT 标签页都有独立的 content script 和独立状态。pending run 保存在该标签页自己的 `sessionStorage` 中：

```text
cfn.pendingRun.v3
```

这样做的原因是：Edge/Chrome 可能节流后台标签页。如果 C 页面在后台完成，content script 可能没有完整捕获所有 DOM 变化；切回 C 页面后，插件仍可以从 `sessionStorage` 恢复“这个标签页之前有一个未完成任务”，再结合当前页面最终态补发通知。

### 4. background.js：系统通知和标签页聚焦

`background.js` 是 Manifest V3 service worker。它负责：

- 接收 content script 发送的 `CHATGPT_FINISHED`。
- 调用 `chrome.notifications.create()` 创建 Windows/浏览器通知。
- 设置 `requireInteraction`，请求系统通知保持显示。
- 记录 notificationId 与 tabId 的映射。
- 用户点击通知时，聚焦对应的 ChatGPT 标签页和窗口。
- 给完成的标签页设置扩展图标 badge。

注意：`requireInteraction` 只是浏览器对系统的请求。Windows、Edge 通知中心、专注助手/勿扰模式可能仍会让通知自动收起，所以本项目同时实现了页面内常驻横幅作为更可靠的补充。

### 5. popup.js / popup.html：设置与诊断

插件弹窗负责：

- 开关功能。
- 保存设置到 `chrome.storage.sync`。
- 测试 Windows 通知。
- 测试弹窗内提示音。
- 测试 ChatGPT 页面内提示音。
- 诊断当前 ChatGPT 页面状态。
- 诊断所有 ChatGPT 标签页状态。
- 强制用当前 AI 文本触发通知，验证通知链路。

## 推荐设置

```text
Windows 通知：开启
提示音：开启
页面内常驻横幅：开启
返回标签页时补提示音：开启
系统通知常驻：开启
需要完成证据：开启
每条用户消息只提醒一次：开启
后台页补通知等待：0
可见页补通知等待：8000
```

`后台页补通知等待` 默认是 0，是为了避免长链路任务在后台思考时被静默误判完成。后台任务主要依赖 pending run + 完成证据 + 切回页面补检测。

## 安装

1. 打开 `edge://extensions/` 或 `chrome://extensions/`。
2. 删除旧版本，避免多个版本同时运行。
3. 解压 zip。
4. 点击“加载解压缩的扩展”或“加载已解压的扩展程序”。
5. 选择 `chatgpt-finish-notifier-v1.6.0` 文件夹。
6. 刷新所有已经打开的 ChatGPT 页面。

## 调试入口

插件弹窗中：

- `检测当前 ChatGPT 页面`：查看当前标签页状态。
- `检测所有 ChatGPT 标签页`：一次性查看所有 ChatGPT 标签页的状态。
- `用当前 AI 文本强制通知`：验证通知链路，不代表自动检测逻辑。

如果自动提醒失败，优先看诊断中的：

- `pending`
- `generating`
- `activeReasons`
- `evidence`
- `evidenceReasons`
- `changed`
- `stable`
- `lastNotify`
- `err`

## 已知限制

- ChatGPT 网页端 DOM 会频繁变化，本插件使用多 selector + 状态机降低失效概率，但不能保证永远不受页面结构变更影响。
- Edge/Chrome 后台标签页会被节流，所以后台页面可能延迟检测；v1.6.0 通过 `sessionStorage` pending run 和切回补检测降低漏报。
- Windows/Edge 是否让通知常驻由系统策略最终决定；插件只能设置 `requireInteraction` 请求常驻。
- 如果浏览器完全冻结了后台标签页，提示音只能在页面恢复执行后播放；页面内横幅也需要页面脚本恢复后才能插入。
