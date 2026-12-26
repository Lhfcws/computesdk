---
"@computesdk/boxlite": patch
---

Warm the HTTP/2 session pool at adapter import (preconnect, opt out with `BOXLITE_PRECONNECT=0`) and route every request through a shared `node:http2` session pool (sessions carry concurrent streams, so a small pool absorbs a burst; `BOXLITE_H2=0` or proxy/fetch-stub environments fall back to `fetch`). Response observability relies on the captured `x-cloud-trace-context` id — the same id Cloud Run request logs carry; outbound `traceparent` is no longer sent.
