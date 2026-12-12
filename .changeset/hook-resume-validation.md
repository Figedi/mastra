---
'@mastra/core': patch
---

Fixed agent resumes using a tool's declared schema when a tool hook suspended the call with its own JSON Schema object. A reply that fails the hook's schema leaves the run suspended so the caller can retry.
