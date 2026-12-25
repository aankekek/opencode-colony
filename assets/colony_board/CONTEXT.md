# `assets/colony_board/` — Local Board Web UI

Static browser UI served exclusively by [src/board/server.ts](../../src/board/server.ts) on `127.0.0.1` (replaces the archived upstream Antigravity sidecar README in [_archive/upstream-colony-board-README.md](../../_archive/upstream-colony-board-README.md)).

| File | Role |
| --- | --- |
| [index.html](index.html) | Board shell (Overview, Board, Members, Graph/Hive, Raw tabs + GIF export modal); loads `/preload.js`, styles, `gif.js`, `hive.js`, `app.js` |
| [app.js](app.js) | Polling client (`GET /api/colony?omitRaw=1`, 60s hidden/0x0 backoff), lazy `/api/colony/raw`, older-message paging (`/api/colony/messages`), feed grouping/filters, `#seq` citation pills, mention graph replay, raw viewer, sandboxed narrator frame host |
| [hive.js](hive.js) | Hive cell visualization reading `snap.plan` (from `plan.json` or `synthesizeColonyPlan()`), `snap.systemAttention`, and Progress Reel frames (`/api/frame`) |
| [gif.js](gif.js) | In-browser animated GIF89a encoder for replay export |
| [narrator_bootstrap.js](narrator_bootstrap.js) | Untrusted iframe helper bridge injected into `view.html` srcdoc |
| [styles.css](styles.css) | Theme-token driven layout and component styles |
| [hive.css](hive.css) | Hive graph styles |

## Data Contract

Consumes `GET /api/colony` produced by [src/board/server.ts](../../src/board/server.ts) with `view` / `raw` shaped by [src/board/snapshot.ts](../../src/board/snapshot.ts) and `plan` shaped by [src/board/plan-synthesis.ts](../../src/board/plan-synthesis.ts). `/preload.js` is generated dynamically by `server.ts` (handles theme messages and iframe bearer fetch).

## Boundary

- `server.ts` serves only extensions in `MIME_TYPES`, so this `CONTEXT.md` is never exposed over HTTP.
- Keep `narrator_bootstrap.js` and `view.html` inside `sandbox="allow-scripts"` with parent message validation.

## Tests

[board-server.test.ts](../../test/board-server.test.ts), [board-contract.test.ts](../../test/board-contract.test.ts).
