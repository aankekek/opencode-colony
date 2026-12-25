# `src/board/` — Local Colony Board HTTP Server

Serves the browser/embedded Colony Board UI (`assets/colony_board/`) on `127.0.0.1`.

| File | Contract |
| --- | --- |
| [server.ts](server.ts) | `startBoardServer()`, `TOKEN_COOKIE`; serves `/api/colony` (ETag, `omitRaw=1`, live `systemAttention`, screenshot `frames`, channel filtering), `/api/colony/raw`, `/api/colony/messages`, `/api/frame`, `POST /api/member/model`, `POST /api/role-models`, `/preload.js`, and allowlisted static assets from `../../assets/colony_board`; re-exports `synthesizeColonyPlan` |
| [snapshot.ts](snapshot.ts) | Sole owner of `view` (`view.json`, `view.html`, 64 KiB cap), `raw` (`board.jsonl`, `members.json`, 64 KiB tail), and workspace-contained screenshot `frames` (`extractScreenshotFrames`, `readColonyFrame`, 10 MiB cap); exports `DEFAULT_URL_HOSTS = ["docs.google.com"]` |
| [plan-synthesis.ts](plan-synthesis.ts) | `synthesizeColonyPlan()` — builds Hive `goal`, `threads`, and `tasks` titles from DB rows and board posts when `plan.json` does not exist |

## Security & Boundaries

- Binds `127.0.0.1` only; validates `Host` and `Origin`.
- Top-level GET with `?token=` exchanges token for `HttpOnly; SameSite=Strict` cookie and redirects to a clean URL. Iframe loads use bearer auth via `preload.js`.
- Static serving requires the extension to exist in `MIME_TYPES`, returning 404 for `.md` (including `assets/colony_board/CONTEXT.md`) or unknown files.
- `server.ts` must not read `view.json`, `view.html`, `board.jsonl`, or `members.json` directly — always delegate to `snapshot.ts`.

## Tests

[board-server.test.ts](../../test/board-server.test.ts), [board-contract.test.ts](../../test/board-contract.test.ts).
