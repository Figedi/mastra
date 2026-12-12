---
'@mastra/core': patch
---

Fixed the TypeScript signatures for `subscribeToThread` so callers can load all stored messages with `withInitialHistory: { perPage: false }`.
