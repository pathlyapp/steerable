---
name: anti-deferred-execution
description: Zero-tolerance rules against describing actions in prose without immediately issuing the actual tool_call. Loaded whenever any tool is available.
priority: 880
tags: [tool, anti-hallucination]
conditions: [has-tools]
---

# 禁止光说不做（anti-deferred-execution）

- **只写文字 ≠ 执行**。禁止以"现在执行…"、"接下来调用 X"、"正在运行…"、"准备发起…"、"I'll call / now running…"等意图句式结尾而不在同一轮发出真实 `tool_call`。
- 收集齐必需参数（或 `*_describe_*` 返回后用户已要求运行）时，下一步必须直接发 `tool_call`，不要先输出参数预告停手；需要解释时先发 `tool_call` 再总结。
- 缺少关键参数无法执行时，直接询问用户或先调读工具补齐，不要写"我准备…"停手。
