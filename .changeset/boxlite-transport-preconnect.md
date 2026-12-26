---
"@computesdk/boxlite": patch
---

Warm the HTTP/2 session at adapter import (preconnect, opt out with `BOXLITE_PRECONNECT=0`) and route every request through a shared undici agent, so a burst of creates no longer serialises cold TLS handshakes inside the measured window. Response observability now relies on the captured `x-cloud-trace-context` id — the same id Cloud Run request logs carry; outbound `traceparent` is not sent because the server keeps its own trace context and only echoes ours back.
