# 架构说明

## 总体架构

本扩展由三部分组成：

1. `content.js`：运行在 ChatGPT 网页上下文中，负责读取页面状态、判断任务是否完成、播放页面内提示音、显示页面内横幅。
2. `background.js`：运行在扩展 service worker 中，负责 Windows/浏览器通知、点击通知后聚焦标签页、扩展图标 badge。
3. `popup.html` + `popup.js`：扩展弹窗，负责设置、测试和诊断。

通信链路：

```text
ChatGPT 页面 DOM
  ↓ MutationObserver / interval scan
content.js 状态机
  ↓ chrome.runtime.sendMessage({ type: 'CHATGPT_FINISHED' })
background.js
  ↓ chrome.notifications.create()
Windows/Edge/Chrome 通知
```

页面内提示链路：

```text
content.js 完成判定
  ├─ 播放 AudioContext 提示音
  ├─ 插入页面内常驻横幅
  └─ 修改 document.title 闪烁
```

## 为什么不能只靠按钮 selector

ChatGPT 网页端经常调整 DOM，以下 selector 都可能变化：

- 停止生成按钮。
- 发送按钮。
- assistant 消息结构。
- 回复底部操作栏。
- 思考/搜索/工具调用状态区域。

所以 v1.6.0 不把任一 selector 作为唯一依据，而是综合使用：

- 最新用户消息。
- 最新 assistant 文本。
- 会话 turn 数。
- 输出文本指纹变化。
- 运行态信号。
- 完成证据。
- 标签页 visibility。
- pending run 持久化状态。

## 状态机

核心状态如下：

```text
IDLE
  页面没有观察到当前任务。

ARMED / PENDING
  发现用户发送、运行态、assistant 输出变化，开始跟踪本轮任务。

ACTIVE
  页面存在运行态信号，例如停止按钮、progressbar、spinner、thinking/searching/analyzing/running 文本。

QUIET
  assistant 输出在 quietMs 内没有变化。

READY_TO_NOTIFY
  满足以下条件：
  - 已 pending；
  - 输出字数达到最小阈值；
  - 输出稳定；
  - 运行态消失并经过 activeClearGraceMs；
  - 有完成证据，或者满足可见页 fallback 条件；
  - 当前 runId 未通知过。

NOTIFIED
  已发送系统通知、页面横幅、提示音、标题闪烁，并记录 runId 防重复。
```

## 完成判定条件

自动通知不是单一条件触发，而是组合条件：

1. **有 pending run**：必须先看到本轮任务的启动迹象。
2. **有 assistant 输出**：最新 AI 文本长度达到 `minAssistantChars`。
3. **输出稳定**：最新 AI 文本在 `quietMs` 毫秒内没有变化。
4. **不处于运行态**：没有 stop/cancel/progressbar/spinner/thinking/searching/running 等信号，或这些信号消失已超过 `activeClearGraceMs`。
5. **有完成证据**：默认要求看到回复操作栏、复制、朗读、赞/踩、重新生成、重试、分享、更多操作等完成信号。
6. **防重复**：同一条用户消息只提醒一次。

## 多标签页策略

每个 ChatGPT 标签页有自己的 content script 实例。为了处理后台标签页被节流的问题，v1.6.0 会把本标签页的 pending run 保存到：

```text
sessionStorage['cfn.pendingRun.v3']
```

这样切回后台标签页时，content script 可以恢复 pending run，而不是把页面最终态误认为历史记录页。

## 防误报策略

长链路任务中，AI 可能长时间不写正文，但仍在搜索、思考、调用工具。v1.6.0 通过以下方式降低误报：

- 默认开启 `requireFinishEvidence`。
- 默认 `backgroundFallbackStableMs = 0`，后台页不靠纯静默时间强行判定完成。
- 运行态检测覆盖 stop/cancel/progressbar/spinner/status 文本。
- `activeClearGraceMs` 要求运行态消失后再等一段时间。
- `oncePerUserMessage` 防止同一任务多阶段输出重复提醒。

## 防漏报策略

- DOM 变化使用 `MutationObserver`。
- 同时保留定时扫描，避免漏掉未触发 mutation 的状态变化。
- pending run 写入 `sessionStorage`，切回标签页后可恢复。
- 可见页 fallback：切回已完成标签页后，如果输出稳定足够久但完成按钮证据缺失，可以补通知。
- 页面内横幅独立于系统通知，系统通知被收起时仍能看到。
