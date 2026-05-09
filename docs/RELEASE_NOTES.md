# Release Notes

## v1.6.0

### 目标

提升多标签页、后台标签页、长链路任务场景下的可靠性，减少漏报和误报。

### 主要变化

- 重构为 pending run 状态机。
- 使用 `sessionStorage` 保存每个标签页的 pending run。
- 切回后台标签页后可恢复状态并补检测。
- 历史对话不会仅因最新用户消息变化就进入任务态。
- 完成证据识别 hover 隐藏的按钮和操作栏。
- 收紧运行态检测，减少误把普通 status/live 区域当成生成中。
- 增加“检测所有 ChatGPT 标签页”。
- 保留页面内常驻横幅，弥补系统通知可能被自动收起的问题。

### 默认建议

- `requireFinishEvidence = true`
- `oncePerUserMessage = true`
- `backgroundFallbackStableMs = 0`
- `visibleFallbackStableMs = 8000`
- `pageBanner = true`
- `stickyNotification = true`
