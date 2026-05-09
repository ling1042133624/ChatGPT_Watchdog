# 排障指南

## 测试按钮都成功，但自动完成不提醒

说明通知权限、提示音、popup 到 content script 的通信大概率正常，问题通常在完成判定。

请打开插件弹窗，点击：

```text
检测当前 ChatGPT 页面
```

重点查看：

- `pending`：是否存在 pending run。
- `generating`：是否仍被判断为生成中。
- `activeReasons`：是什么运行态信号阻止了完成。
- `evidence`：是否检测到完成证据。
- `evidenceReasons`：检测到了哪些完成控件。
- `changed`：是否检测到本轮 assistant 输出变化。
- `stable`：输出稳定了多久。
- `lastNotify`：是否已经通知过。
- `err`：是否有异常。

## 多个 ChatGPT 标签页时排查

点击：

```text
检测所有 ChatGPT 标签页
```

它会列出每个 ChatGPT 标签页的：

- tabId
- active
- url
- armed
- pending
- generating
- evidence
- changed
- output
- source
- stable
- lastNotify
- err

用于判断是哪个标签页状态机没有进入 pending，还是被 running/evidence 条件卡住。

## 系统通知 2-3 秒消失

扩展已设置：

```js
requireInteraction: true
```

但 Windows、Edge 通知中心、专注助手/勿扰模式可能仍然让通知自动收起。扩展无法 100% 强制系统通知常驻。

建议开启：

```text
页面内常驻横幅：开启
```

页面横幅由 content script 插入 ChatGPT 页面右上角，需要手动关闭，不依赖 Windows 通知策略。

## 长链路任务提前提醒

建议保持：

```text
需要完成证据：开启
后台页补通知等待：0
每条用户消息只提醒一次：开启
```

这可以避免后台长任务只因为正文稳定就被误判完成。

## 已完成但仍不提醒

可能原因：

1. ChatGPT 页面 DOM 又发生变化，完成证据 selector 需要更新。
2. 页面被浏览器冻结，content script 没有恢复执行。
3. `requireFinishEvidence` 开启，但页面未渲染完成操作栏。
4. 该 runId 已经被标记为通知过。

临时验证通知链路可点击：

```text
用当前 AI 文本强制通知
```

如果强制通知成功，说明问题仍在自动判定逻辑；如果失败，问题在权限、后台脚本或浏览器通知策略。
