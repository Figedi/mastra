---
'@mastra/core': patch
---

Fixed durable tools missing `context.agent.flushMessages()` so a tool can save the current turn before reading the thread.
