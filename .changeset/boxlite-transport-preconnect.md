---
"@computesdk/boxlite": patch
---

Warm the HTTP/2 session pool at adapter import (preconnect, opt out with `BOXLITE_PRECONNECT=0`) and route every request through a shared undici agent, so a burst of creates spreads over warm sessions instead of serialising cold TLS handshakes inside the measured window. The pool is sized for the documented burst profile (100 sessions: with allowH2, undici 7.x runs one in-flight non-idempotent request per session, and `BOXLITE_H2=0` pins HTTP/1.1). Response observability now relies on the captured `x-cloud-trace-context` id — the same id Cloud Run request logs carry; outbound `traceparent` is no longer sent.
