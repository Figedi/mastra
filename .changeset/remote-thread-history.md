---
'@mastra/core': patch
---

Fixed a gap when reconnecting to a thread while an agent is streaming on another runtime. Subscriptions with `withInitialHistory` now include output retained by the pubsub cache that has not yet been saved to memory.
