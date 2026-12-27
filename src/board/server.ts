import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_URL_HOSTS,
  extractScreenshotFrames,
  readColonyFileSnapshot,
  readColonyFrame,
  readColonyRawSnapshot,
  readColonyViewSnapshot,
} from "./snapshot.js";
import {
  synthesizeColonyPlan,
  type SynthesizedColonyPlan,
  type SynthesizePlanArgs,
} from "./plan-synthesis.js";
import { isVerificationTask } from "../core/verification-tasks.js";
import { hasFreshVerifierPass } from "../runtime/monitor.js";
import type { ColonyBoardDB } from "../storage/db.js";
import { formatModelSpec, parseModelSpec, type AvailableModelEntry } from "../core/models.js";
import type { BoardPostRow, MemberRole, MemberRow } from "../types.js";

export {
  synthesizeColonyPlan,
  type SynthesizedColonyPlan,
  type SynthesizePlanArgs,
};

export interface BoardServerDeps {
  db: ColonyBoardDB;
  getAvailableModels: () => Promise<{ defaultModel?: { providerID: string; modelID: string }; models: AvailableModelEntry[] }>;
  switchMemberModel: (colonyId: string, memberName: string, model?: string, variant?: string) => Promise<unknown>;
  setRoleModelDefault: (role: MemberRole, spec: string) => void;
  getRoleModelDefaults: () => Partial<Record<MemberRole, string>>;
  stallTimeoutMs?: number;
  modelCacheTtlMs?: number;
  workspaceRoot?: string;
}

export interface BoardServerHandle {
  url: string;
  port: number;
  token: string;
  isAlive: () => boolean;
  close: () => Promise<void>;
}

const MAX_BODY_BYTES = 65_536;
const MAX_NARRATOR_FRAMES = 16;
const NARRATOR_FRAME_TTL_MS = 30_000;
const MAX_NARRATOR_FRAME_BYTES = 256 * 1024;
const DEFAULT_STALL_TIMEOUT_MS = 180_000;
const DEFAULT_MODEL_CACHE_TTL_MS = 15_000;
const __dirname = dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = join(__dirname, "..", "..", "assets", "colony_board");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "frame-src 'self' blob: data:",
].join("; ");

const NARRATOR_FRAME_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
  "img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; " +
  "form-action 'none'; base-uri 'none'";

// Applied to every response (JSON, preload.js, static assets, 404s, auth failures).
// The bootstrap URL carries `?token=` once; it is exchanged for an HttpOnly
// cookie and the redirect drops it, so never leak it via Referer either.
const BASE_RESPONSE_HEADERS: Record<string, string> = {
  "Content-Security-Policy": CSP_HEADER,
  "Referrer-Policy": "no-referrer",
};

function formatBoardMessage(
  p: BoardPostRow,
  channelSubscribers?: ReadonlyMap<string, readonly string[]>,
) {
  const mentions = safeParseStringArray(p.mentions_json);
  const channelMentions = safeParseStringArray(p.channel_mentions_json);
  // app.js reads `via_channel` as resolved member names reached via
  // `@#channel` (targetsOf / visibleMessages), not channel names.
  const viaSeen = new Set<string>();
  const via_channel: string[] = [];
  if (channelSubscribers) {
    for (const ch of channelMentions) {
      for (const name of channelSubscribers.get(ch) ?? []) {
        if (name === p.author_name || viaSeen.has(name)) continue;
        viaSeen.add(name);
        via_channel.push(name);
      }
    }
  }
  return {
    seq: p.colony_seq,
    channel: p.channel,
    agent: p.author_name,
    author: p.author_name,
    mentions,
    via_channel,
    channelMentions,
    channel_mentions: channelMentions,
    all: p.is_all === 1,
    isAll: p.is_all === 1,
    text: p.body,
    ts: p.created_at,
    time: new Date(p.created_at).toISOString(),
  };
}

function buildChannelSubscribers(
  db: ColonyBoardDB,
  colonyId: string,
  members: MemberRow[],
  posts: BoardPostRow[],
): Map<string, string[]> {
  const idToName = new Map(members.map((m) => [m.id, m.name]));
  const needed = new Set<string>();
  for (const p of posts) {
    for (const ch of safeParseStringArray(p.channel_mentions_json)) needed.add(ch);
  }
  const map = new Map<string, string[]>();
  for (const ch of needed) {
    const seen = new Set<string>();
    const names: string[] = [];
    for (const id of db.getChannelSubscriberIds(colonyId, ch)) {
      const name = idToName.get(id);
      if (!name || seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
    map.set(ch, names);
  }
  return map;
}

function isGlobalReaderRole(role: MemberRole): boolean {
  return role === "coordinator" || role === "monitor" || role === "narrator";
}

function resolveColonyAndMember(db: ColonyBoardDB, searchParams: URLSearchParams) {
  const colonyIdParam = searchParams.get("colonyId");
  const conversationIdParam = searchParams.get("conversationId");
  if (colonyIdParam) {
    const colony = db.getColony(colonyIdParam);
    let convMember: MemberRow | undefined;
    if (colony && conversationIdParam) {
      // Scope strictly to this colony: a session that is only a member of
      // another colony must not restrict channels or identity here.
      // listMembers is rowid-ASC, so searching in reverse makes the
      // latest row win if a session was re-added to this colony.
      const members = db.listMembers(colony.id, true);
      for (let i = members.length - 1; i >= 0; i--) {
        if (members[i].session_id === conversationIdParam) {
          convMember = members[i];
          break;
        }
      }
    }
    return { colony, convMember, conversationIdParam };
  }
  let convMember = conversationIdParam ? db.getLatestMemberBySession(conversationIdParam) : undefined;
  const colony = convMember ? db.getColony(convMember.colony_id) : db.getActiveColonies()[0];
  if (colony && convMember && convMember.colony_id !== colony.id) {
    convMember = undefined;
  }
  return { colony, convMember, conversationIdParam };
}

function parsePositiveInt(raw: string | null): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

const VALID_ROLE_KEYS = new Set<MemberRole>(["coordinator", "worker", "verifier", "monitor", "narrator"]);

class HttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

function readJsonFileSafe(filePath: string): unknown {
  try {
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, "utf8");
    if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function safeParseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

async function readBodyJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new HttpError(413, "Payload too large (max 64 KB)");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

async function readNarratorFrameJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_NARRATOR_FRAME_BYTES) {
      throw new HttpError(413, "Payload too large (max 256 KB)");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

function sendJson(res: ServerResponse, status: number, data: unknown) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...BASE_RESPONSE_HEADERS,
  });
  res.end(body);
}

function isAllowedHost(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  return hostHeader === `127.0.0.1:${port}` || hostHeader === `localhost:${port}`;
}

function isAllowedOrigin(originHeader: string | undefined, port: number): boolean {
  if (!originHeader) return true;
  return originHeader === `http://127.0.0.1:${port}` || originHeader === `http://localhost:${port}`;
}

function hasValidBearer(req: IncomingMessage, expectedToken: string): boolean {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith("Bearer ")) return false;
  return auth.slice("Bearer ".length).trim() === expectedToken;
}

/** Name of the cookie the token exchange sets. Same-origin, HttpOnly, Strict. */
export const TOKEN_COOKIE = "colony_board_token";

function readCookie(req: IncomingMessage, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Accept either the bearer header (scripts, tests) or the cookie the token
 * exchange sets (the browser pane). The pane never sees the token in JS: the
 * first GET swaps `?token=` for an HttpOnly cookie and redirects to a clean URL.
 */
function hasValidAuth(req: IncomingMessage, expectedToken: string): boolean {
  return hasValidBearer(req, expectedToken) || readCookie(req, TOKEN_COOKIE) === expectedToken;
}

const PRELOAD_JS = `(() => {
  const root = document.documentElement;
  const applyTheme = () => {
    const isLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
    root.dataset.theme = isLight ? 'light' : 'dark';
    root.style.colorScheme = isLight ? 'light' : 'dark';
    if (isLight) {
      root.style.setProperty('--background', '#f8f8f7');
      root.style.setProperty('--foreground', '#0b0b0b');
      root.style.setProperty('--secondary-foreground', '#52514e');
      root.style.setProperty('--card', '#ffffff');
      root.style.setProperty('--secondary', '#f1f1ef');
      root.style.setProperty('--muted', '#f4f4f2');
      root.style.setProperty('--border', '#e7e6e2');
      root.style.setProperty('--card-border', '#e7e6e2');
      root.style.setProperty('--primary', '#2a78d6');
      root.style.setProperty('--muted-foreground', '#8a8984');
      root.style.setProperty('--sw-success', '#0ca30c');
      root.style.setProperty('--sw-warning', '#d99a0b');
      root.style.setProperty('--sw-error', '#d03b3b');
    } else {
      root.style.setProperty('--background', '#141413');
      root.style.setProperty('--foreground', '#ededec');
      root.style.setProperty('--secondary-foreground', '#b5b4b0');
      root.style.setProperty('--card', '#1d1d1c');
      root.style.setProperty('--secondary', '#262625');
      root.style.setProperty('--muted', '#1a1a19');
      root.style.setProperty('--border', '#2f2f2d');
      root.style.setProperty('--card-border', '#2f2f2d');
      root.style.setProperty('--primary', '#4a90e2');
      root.style.setProperty('--muted-foreground', '#8a8984');
      root.style.setProperty('--sw-success', '#2cc28c');
      root.style.setProperty('--sw-warning', '#f0b429');
      root.style.setProperty('--sw-error', '#e05252');
    }
  };
  applyTheme();
  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', applyTheme);
  }
  const applyThemeMessage = (data) => {
    if (!data || data.type !== 'colony:theme') return;
    if (data.mode === 'light' || data.mode === 'dark') {
      root.dataset.theme = data.mode;
      root.style.colorScheme = data.mode;
    }
    if (data.tokens && typeof data.tokens === 'object') {
      for (const [k, v] of Object.entries(data.tokens)) {
        if (typeof k === 'string' && k.startsWith('--') && typeof v === 'string' && v.trim()) {
          root.style.setProperty(k, v.trim());
        }
      }
    }
  };
  window.addEventListener('opencode:message', (event) => {
    applyThemeMessage(event && event.detail);
  });
  window.addEventListener('message', (event) => {
    if (event.source !== window.parent && event.source !== window.opener) return;
    applyThemeMessage(event && event.data);
  });
  // iframe fallback: a top-level load is redirected after swapping ?token= for
  // an HttpOnly cookie, but a cross-site iframe is not sent that cookie.
  const token = new URLSearchParams(window.location.search).get('token');
  if (token && typeof window.fetch === 'function') {
    const origFetch = window.fetch.bind(window);
    window.fetch = (input, init = {}) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input && input.url) || '';
      if (url.startsWith('/api/') || url.startsWith(window.location.origin + '/api/')) {
        const headers = new Headers(
          init.headers ||
            (typeof input !== 'string' && !(input instanceof URL) && input && input.headers) ||
            undefined,
        );
        if (!headers.has('Authorization')) headers.set('Authorization', 'Bearer ' + token);
        if (init.method && init.method.toUpperCase() === 'POST' && !headers.has('Content-Type')) {
          headers.set('Content-Type', 'application/json');
        }
        return origFetch(input, { ...init, headers });
      }
      return origFetch(input, init);
    };
  }
  // Only install the sidecar shim when a host bridge actually exists, so a
  // standalone browser tab (no window.opencode, top-level window) does not
  // advertise a working toggleConversation that silently no-ops.
  const hasHostBridge = Boolean(
    (window.opencode && typeof window.opencode.postMessage === 'function') ||
    (window.parent && window.parent !== window),
  );
  if (!window.sidecar && hasHostBridge) {
    window.sidecar = {
      ui: {
        toggleConversation(sessionID, name) {
          if (!sessionID) return;
          const payload = { type: 'colony:open_session', sessionID, name: name || sessionID };
          if (window.opencode && typeof window.opencode.postMessage === 'function') {
            window.opencode.postMessage(payload);
          } else if (window.parent && window.parent !== window) {
            window.parent.postMessage(payload, '*');
          }
        },
      },
    };
  }
})();
`;

export async function startBoardServer(deps: BoardServerDeps, port = 0): Promise<BoardServerHandle> {
  const token = randomBytes(24).toString("hex");
  let actualPort = port;
  let dead = false;
  const openSockets = new Set<Socket>();
  const narratorFrames = new Map<string, { html: string; expiresAt: number }>();
  const modelCacheTtlMs = Math.max(0, deps.modelCacheTtlMs ?? DEFAULT_MODEL_CACHE_TTL_MS);
  let cachedCatalog:
    | { expiresAt: number; value: Awaited<ReturnType<BoardServerDeps["getAvailableModels"]>> }
    | undefined;
  let inflightCatalog: Promise<Awaited<ReturnType<BoardServerDeps["getAvailableModels"]>>> | undefined;

  const getCatalog = async () => {
    const now = Date.now();
    if (modelCacheTtlMs > 0 && cachedCatalog && now < cachedCatalog.expiresAt) {
      return cachedCatalog.value;
    }
    if (inflightCatalog) return inflightCatalog;
    inflightCatalog = deps.getAvailableModels().then(
      (value) => {
        if (modelCacheTtlMs > 0) {
          cachedCatalog = { expiresAt: Date.now() + modelCacheTtlMs, value };
        }
        inflightCatalog = undefined;
        return value;
      },
      (err) => {
        inflightCatalog = undefined;
        throw err;
      },
    );
    return inflightCatalog;
  };

  const server: Server = createServer(async (req, res) => {
    try {
      if (!isAllowedHost(req.headers.host, actualPort)) {
        return sendJson(res, 403, { ok: false, error: "Forbidden host" });
      }
      if (!isAllowedOrigin(req.headers.origin, actualPort)) {
        return sendJson(res, 403, { ok: false, error: "Forbidden origin" });
      }

      const reqUrl = new URL(req.url ?? "/", `http://127.0.0.1:${actualPort}`);

      if (req.method === "POST" && reqUrl.pathname === "/api/narrator-frame") {
        if (!hasValidAuth(req, token)) {
          return sendJson(res, 401, { ok: false, error: "Unauthorized" });
        }
        const contentType = req.headers["content-type"] ?? "";
        if (!contentType.toLowerCase().startsWith("application/json")) {
          return sendJson(res, 415, { ok: false, error: "Content-Type must be application/json" });
        }
        const body = await readNarratorFrameJson(req);
        if (typeof body.html !== "string") {
          return sendJson(res, 400, { ok: false, error: "html must be a string" });
        }
        const now = Date.now();
        for (const [id, entry] of narratorFrames) {
          if (entry.expiresAt <= now) narratorFrames.delete(id);
        }
        if (narratorFrames.size >= MAX_NARRATOR_FRAMES) {
          const oldest = narratorFrames.keys().next().value;
          if (oldest !== undefined) narratorFrames.delete(oldest);
        }
        const id = randomBytes(16).toString("hex");
        narratorFrames.set(id, { html: body.html, expiresAt: now + NARRATOR_FRAME_TTL_MS });
        return sendJson(res, 200, { ok: true, id });
      }

      const narratorFrameMatch = req.method === "GET" && reqUrl.pathname.match(/^\/api\/narrator-frame\/([a-f0-9]{32})$/);
      if (narratorFrameMatch) {
        const id = narratorFrameMatch[1];
        const entry = narratorFrames.get(id);
        narratorFrames.delete(id);
        if (!entry || entry.expiresAt <= Date.now()) {
          res.writeHead(404, BASE_RESPONSE_HEADERS);
          res.end("Not found");
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": NARRATOR_FRAME_CSP,
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(entry.html);
        return;
      }

      // Token exchange: the URL the plugin hands out carries ?token=. For a
      // top-level navigation (a browser tab) swap it for an HttpOnly
      // SameSite=Strict cookie and redirect to the same path without it, so the
      // token never stays in the address bar, history or a Referer.
      //
      // An iframe load (the desktop app's pane) keeps the current behaviour: a
      // cross-site iframe is not sent SameSite cookies, so preload.js still
      // reads ?token= there and adds the bearer header.
      const fetchDest = req.headers["sec-fetch-dest"];
      const isTopLevelNavigation = fetchDest === undefined || fetchDest === "document";
      if (req.method === "GET" && reqUrl.searchParams.has("token") && isTopLevelNavigation) {
        if (reqUrl.searchParams.get("token") !== token) {
          return sendJson(res, 401, { ok: false, error: "Unauthorized" });
        }
        const rest = new URL(reqUrl);
        rest.searchParams.delete("token");
        const query = rest.searchParams.toString();
        res.writeHead(302, {
          "Set-Cookie": `${TOKEN_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/`,
          Location: `${rest.pathname}${query ? `?${query}` : ""}`,
          "Cache-Control": "no-store",
          ...BASE_RESPONSE_HEADERS,
        });
        res.end();
        return;
      }

      if (req.method === "GET" && reqUrl.pathname === "/api/colony") {
        if (!hasValidAuth(req, token)) {
          return sendJson(res, 401, { ok: false, error: "Unauthorized" });
        }
        const { colony, convMember, conversationIdParam } = resolveColonyAndMember(deps.db, reqUrl.searchParams);
        const etagParam = reqUrl.searchParams.get("etag");
        const omitRaw = reqUrl.searchParams.get("omitRaw") === "1";

        if (!colony) {
          return sendJson(res, 200, { colony: null });
        }

        const members = deps.db.listMembers(colony.id, true);
        const channels = deps.db.listChannels(colony.id);
        const dbTasks = deps.db.listTasks(colony.id);
        const { posts: rawPosts, hasMore } = deps.db.getLatestPostsWindow(colony.id, 500, "*");
        const latestPost = deps.db.getLatestPost(colony.id);
        const head = latestPost ? latestPost.colony_seq : 0;

        let unseen: number[] = [];
        let posts = rawPosts;
        if (convMember && !isGlobalReaderRole(convMember.role)) {
          const allowedChannels = new Set(deps.db.getMemberChannels(colony.id, convMember.id));
          unseen = rawPosts
            .filter((p) => p.channel !== "main" && !allowedChannels.has(p.channel))
            .map((p) => p.colony_seq);
          posts = rawPosts.filter((p) => p.channel === "main" || allowedChannels.has(p.channel));
        }

        const postCounts = new Map<string, number>();
        const edgeMap = new Map<string, { from: string; to: string; count: number; viaAll: boolean }>();
        const knownEdgeTargets = new Set<string>();
        for (const m of members) {
          knownEdgeTargets.add(m.name);
          if (m.group_prefix) knownEdgeTargets.add(m.group_prefix);
        }
        for (const p of posts) {
          postCounts.set(p.author_name, (postCounts.get(p.author_name) ?? 0) + 1);
          const mentions = safeParseStringArray(p.mentions_json);
          if (p.is_all === 1) {
            for (const m of members) {
              if (m.name === p.author_name || m.role === "monitor" || m.role === "narrator") continue;
              const key = `${p.author_name}->${m.name}`;
              const cur = edgeMap.get(key) ?? { from: p.author_name, to: m.name, count: 0, viaAll: true };
              cur.count += 1;
              edgeMap.set(key, cur);
            }
          }
          for (const target of mentions) {
            if (!knownEdgeTargets.has(target)) continue;
            const key = `${p.author_name}->${target}`;
            const cur = edgeMap.get(key) ?? { from: p.author_name, to: target, count: 0, viaAll: false };
            cur.count += 1;
            cur.viaAll = false;
            edgeMap.set(key, cur);
          }
        }

        const stallTimeoutMs = deps.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
        const stallMinutes = Math.max(1, Math.round(stallTimeoutMs / 60_000));
        const now = Date.now();
        const systemAttention: Array<{
          id: string;
          member: string;
          kind: "quota" | "error" | "stuck";
          detail: string;
          text: string;
          conversation_id: string;
        }> = [];
        if (colony.status === "running") {
          for (const m of members) {
            if (m.state === "killed" || isGlobalReaderRole(m.role)) continue;
            if (m.paused_quota === 1) {
              const detail = m.last_error || "Paused on provider quota/rate limit";
              systemAttention.push({
                id: `sys-${m.name}-quota`,
                member: m.name,
                kind: "quota",
                detail,
                text: detail,
                conversation_id: m.session_id,
              });
            } else if (m.last_error) {
              systemAttention.push({
                id: `sys-${m.name}-error`,
                member: m.name,
                kind: "error",
                detail: m.last_error,
                text: m.last_error,
                conversation_id: m.session_id,
              });
            }
            if (m.state === "working" && now - m.last_active_at >= stallTimeoutMs) {
              const detail = `Working without activity for over ${stallMinutes}m`;
              systemAttention.push({
                id: `sys-${m.name}-stuck`,
                member: m.name,
                kind: "stuck",
                detail,
                text: detail,
                conversation_id: m.session_id,
              });
            }
          }
        }

        const effectiveWorkspaceRoot =
          deps.workspaceRoot ?? members.find((m) => m.role === "coordinator")?.workspace_dir;
        const frames = effectiveWorkspaceRoot ? extractScreenshotFrames(posts, effectiveWorkspaceRoot) : [];

        const catalog = await getCatalog();
        const colonyDir = deps.db.getColonyDir(colony.id);
        const files = omitRaw
          ? { view: readColonyViewSnapshot(colonyDir), raw: null }
          : readColonyFileSnapshot(colonyDir);
        const planJson = readJsonFileSafe(join(colonyDir, "plan.json"));
        const effectivePlan =
          planJson ??
          synthesizeColonyPlan({
            colony,
            members,
            dbTasks,
            posts,
          });

        const assignedTaskMemberIds = new Set(dbTasks.map((t) => t.assignee_member_id).filter(Boolean));
        const assignedTaskMemberNames = new Set(dbTasks.map((t) => t.assignee_name).filter(Boolean));
        const unassignedVerifier =
          members.find(
            (m) =>
              m.role === "verifier" &&
              m.state !== "killed" &&
              !assignedTaskMemberIds.has(m.id) &&
              !assignedTaskMemberNames.has(m.name),
          ) ??
          members.find(
            (m) =>
              m.role === "verifier" &&
              !assignedTaskMemberIds.has(m.id) &&
              !assignedTaskMemberNames.has(m.name),
          );

        const liveVerifier = members.find(
          (m) => m.role === "verifier" && m.state !== "killed",
        );
        const anyVerifier = members.find((m) => m.role === "verifier");
        const verificationGateVerifier = unassignedVerifier ?? liveVerifier ?? anyVerifier;

        const verifierHasFreshPass = verificationGateVerifier
          ? hasFreshVerifierPass(deps.db, colony.id, members)
          : false;

        const channelSubscribers = buildChannelSubscribers(deps.db, colony.id, members, posts);

        const payload = {
          conversationId: conversationIdParam ?? "",
          member: convMember?.name ?? null,
          colony: colony.id,
          id: colony.id,
          title: colony.title,
          objective: colony.objective,
          status: colony.status,
          head,
          hasMore,
          unseen,
          graphTab: true,
          rawTab: true,
          builtinOverview: true,
          systemAttention,
          channels: channels.filter((c) => c.name !== "main"),
          tasks: dbTasks.map((t) => {
            if (verificationGateVerifier && isVerificationTask(t)) {
              const verStatus =
                colony.status === "completed" || verifierHasFreshPass
                  ? "done"
                  : verificationGateVerifier.state === "working"
                    ? "assigned"
                    : "open";
              return {
                id: t.id,
                seq: t.seq,
                label: t.label,
                status: verStatus,
                assignee: verificationGateVerifier.name,
              };
            }
            return {
              id: t.id,
              seq: t.seq,
              label: t.label,
              status: t.status,
              assignee: t.assignee_name,
            };
          }),
          members: members.map((m) => {
            const memberChannels = deps.db.getMemberChannels(colony.id, m.id);
            return {
              id: m.id,
              name: m.name,
              role: m.role,
              addedBy: m.added_by,
              status: m.state,
              state: m.state,
              killed: m.state === "killed",
              conversation_id: m.session_id,
              local: true,
              pausedQuota: m.paused_quota === 1,
              lastError: m.last_error,
              model: m.model_provider && m.model_id ? `${m.model_provider}/${m.model_id}` : null,
              variant: m.model_variant,
              workspaceMode: m.workspace_mode,
              workspace_mode: m.workspace_mode,
              workspaceDir: m.workspace_dir,
              workspace: m.workspace_dir,
              channels: memberChannels,
              wakeMode: m.wake_mode,
              steps: m.steps,
              posts: postCounts.get(m.name) ?? 0,
              activity: m.activity,
              activityKind: m.activity_kind,
              wait_since: m.wait_since,
              brief: m.brief,
              assignedTasks: dbTasks.filter((t) => t.assignee_member_id === m.id).map((t) => t.label),
              unread: deps.db.countUnreadForMember(colony.id, m.id, m.name, m.last_read_seq, memberChannels),
              lastReadSeq: m.last_read_seq,
              last_read_seq: m.last_read_seq,
              lastPostSeq: m.last_post_seq,
            };
          }),
          messages: posts.map((p) => formatBoardMessage(p, channelSubscribers)),
          edges: Array.from(edgeMap.values()),
          view: files.view,
          plan: effectivePlan,
          dir: colonyDir,
          raw: files.raw,
          urlHosts: [...DEFAULT_URL_HOSTS],
          frames,
          availableModels: catalog.models,
          roleModels: deps.getRoleModelDefaults(),
        };

        const etag = createHash("sha1").update(JSON.stringify(payload)).digest("hex").slice(0, 12);
        if (etagParam && etagParam === etag) {
          return sendJson(res, 200, {
            colony: colony.id,
            unchanged: true,
            etag,
            member: convMember?.name ?? null,
          });
        }
        return sendJson(res, 200, { ...payload, etag });
      }

      if (req.method === "GET" && reqUrl.pathname === "/api/colony/raw") {
        if (!hasValidAuth(req, token)) {
          return sendJson(res, 401, { ok: false, error: "Unauthorized" });
        }
        const { colony } = resolveColonyAndMember(deps.db, reqUrl.searchParams);
        if (!colony) {
          return sendJson(res, 200, { colony: null, raw: null });
        }
        const colonyDir = deps.db.getColonyDir(colony.id);
        return sendJson(res, 200, { colony: colony.id, raw: readColonyRawSnapshot(colonyDir) });
      }

      if (req.method === "GET" && reqUrl.pathname === "/api/colony/messages") {
        if (!hasValidAuth(req, token)) {
          return sendJson(res, 401, { ok: false, error: "Unauthorized" });
        }
        const beforeSeq = parsePositiveInt(reqUrl.searchParams.get("beforeSeq"));
        if (beforeSeq === null) {
          return sendJson(res, 400, { ok: false, error: "beforeSeq must be a positive integer" });
        }
        const rawLimit = reqUrl.searchParams.get("limit");
        const parsedLimit = rawLimit !== null ? Number(rawLimit) : 100;
        const limit = Number.isFinite(parsedLimit)
          ? Math.min(200, Math.max(1, Math.trunc(parsedLimit)))
          : 100;

        const { colony, convMember } = resolveColonyAndMember(deps.db, reqUrl.searchParams);
        if (!colony) {
          return sendJson(res, 200, { colony: null, messages: [], hasMore: false });
        }

        const allowedChannels =
          convMember && !isGlobalReaderRole(convMember.role)
            ? new Set(deps.db.getMemberChannels(colony.id, convMember.id))
            : null;

        let posts: BoardPostRow[];
        let hasMore: boolean;
        if (!allowedChannels) {
          const page = deps.db.getPostsBefore(colony.id, beforeSeq, limit);
          posts = page.posts;
          hasMore = page.hasMore;
        } else {
          const matched: BoardPostRow[] = [];
          let cursor = beforeSeq;
          const batchSize = Math.min(200, Math.max(limit, 50));
          while (matched.length < limit + 1) {
            const page = deps.db.getPostsBefore(colony.id, cursor, batchSize);
            if (page.posts.length === 0) break;
            for (let i = page.posts.length - 1; i >= 0; i--) {
              const post = page.posts[i];
              if (post.channel === "main" || allowedChannels.has(post.channel)) {
                matched.push(post);
                if (matched.length === limit + 1) break;
              }
            }
            if (matched.length >= limit + 1 || !page.hasMore) break;
            cursor = page.posts[0].colony_seq;
          }
          hasMore = matched.length > limit;
          posts = (hasMore ? matched.slice(0, limit) : matched).reverse();
        }

        const channelSubscribers = buildChannelSubscribers(
          deps.db,
          colony.id,
          deps.db.listMembers(colony.id, true),
          posts,
        );

        return sendJson(res, 200, {
          colony: colony.id,
          messages: posts.map((p) => formatBoardMessage(p, channelSubscribers)),
          hasMore,
        });
      }

      if (req.method === "GET" && reqUrl.pathname === "/api/frame") {
        if (!hasValidAuth(req, token)) {
          return sendJson(res, 401, { ok: false, error: "Unauthorized" });
        }
        const pathParam = reqUrl.searchParams.get("path");
        if (!pathParam) {
          return sendJson(res, 400, { ok: false, error: "Missing path query parameter" });
        }
        const { colony } = resolveColonyAndMember(deps.db, reqUrl.searchParams);
        const effectiveWorkspaceRoot =
          deps.workspaceRoot ??
          (colony ? deps.db.listMembers(colony.id, true).find((m) => m.role === "coordinator")?.workspace_dir : undefined);
        const frame = effectiveWorkspaceRoot ? readColonyFrame(effectiveWorkspaceRoot, pathParam) : null;
        if (!frame) {
          res.writeHead(404, BASE_RESPONSE_HEADERS);
          res.end("Not found");
          return;
        }
        res.writeHead(200, {
          "Content-Type": frame.mime,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
          ...BASE_RESPONSE_HEADERS,
        });
        res.end(frame.bytes);
        return;
      }

      if (req.method === "POST" && (reqUrl.pathname === "/api/member/model" || reqUrl.pathname === "/api/role-models")) {
        if (!hasValidAuth(req, token)) {
          return sendJson(res, 401, { ok: false, error: "Unauthorized" });
        }
        const contentType = req.headers["content-type"] ?? "";
        if (!contentType.toLowerCase().startsWith("application/json")) {
          return sendJson(res, 415, { ok: false, error: "Content-Type must be application/json" });
        }

        const body = await readBodyJson(req);
        if (reqUrl.pathname === "/api/member/model") {
          const colonyId = String(body.colonyId ?? "");
          const name = String(body.name ?? "");
          const target = deps.db.getMemberByName(colonyId, name);
          if (target?.role === "coordinator") {
            return sendJson(res, 403, { ok: false, error: "Coordinator model cannot be switched via board HTTP endpoint." });
          }
          const model = typeof body.model === "string" ? body.model : undefined;
          const variant = typeof body.variant === "string" ? body.variant : undefined;
          const result = await deps.switchMemberModel(colonyId, name, model, variant);
          return sendJson(res, 200, { ok: true, result });
        }

        const roleInput = typeof body.role === "string" ? body.role.trim() : "";
        if (!VALID_ROLE_KEYS.has(roleInput as MemberRole)) {
          return sendJson(res, 400, { ok: false, error: "Unknown role" });
        }
        const role = roleInput as MemberRole;

        // The board UI historically sent `spec`; the RPC/tool path uses `model`.
        const rawSpec = typeof body.spec === "string" ? body.spec : typeof body.model === "string" ? body.model : "";
        if (!rawSpec.trim()) {
          return sendJson(res, 400, { ok: false, error: "Model must be specified" });
        }
        let parsed: ReturnType<typeof parseModelSpec>;
        let spec: string;
        try {
          parsed = parseModelSpec(rawSpec);
          if (!parsed?.providerID || !parsed.id) {
            return sendJson(res, 400, {
              ok: false,
              error: `Model must use "providerID/modelID" or "providerID/modelID#variant" format (got "${rawSpec.trim()}").`,
            });
          }
          spec = formatModelSpec(parsed);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }

        const catalog = await getCatalog();
        if (catalog.models.length > 0) {
          const match = catalog.models.find((m) => m.providerID === parsed!.providerID && m.id === parsed!.id);
          if (!match) {
            return sendJson(res, 400, {
              ok: false,
              error: `Model "${parsed.providerID}/${parsed.id}" not found in available catalog.`,
            });
          }
          if (parsed.variant) {
            if (match.variants.length === 0) {
              return sendJson(res, 400, {
                ok: false,
                error: `Model "${match.spec}" does not support variants.`,
              });
            }
            if (!match.variants.includes(parsed.variant)) {
              return sendJson(res, 400, {
                ok: false,
                error: `Variant "${parsed.variant}" is not supported by ${match.spec}. Available variants: ${match.variants.join(", ")}.`,
              });
            }
          }
        }

        deps.setRoleModelDefault(role, spec);
        return sendJson(res, 200, { ok: true, roleModels: deps.getRoleModelDefaults() });
      }

      if (req.method === "GET" && reqUrl.pathname === "/preload.js") {
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "no-store",
          ...BASE_RESPONSE_HEADERS,
        });
        res.end(PRELOAD_JS);
        return;
      }

      if (req.method === "GET") {
        const relPath = reqUrl.pathname === "/" ? "index.html" : reqUrl.pathname.replace(/^\/+/, "");
        const safeRel = normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, "");
        const filePath = join(ASSETS_DIR, safeRel);
        const ext = extname(filePath).toLowerCase();
        const mime = MIME_TYPES[ext];
        if (mime && filePath.startsWith(ASSETS_DIR + sep) && existsSync(filePath)) {
          res.writeHead(200, {
            "Content-Type": mime,
            "Cache-Control": "no-store",
            ...BASE_RESPONSE_HEADERS,
          });
          res.end(readFileSync(filePath));
          return;
        }
      }

      res.writeHead(404, BASE_RESPONSE_HEADERS);
      res.end("Not found");
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 400;
      sendJson(res, status, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  server.on("connection", (socket: Socket) => {
    openSockets.add(socket);
    socket.once("close", () => openSockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    const onStartupError = (err: Error) => {
      dead = true;
      reject(err);
    };
    server.once("error", onStartupError);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", onStartupError);
      server.on("error", (err) => {
        dead = true;
        console.error("[opencode-colony] board-server error:", err);
      });
      server.on("close", () => {
        dead = true;
        narratorFrames.clear();
      });
      resolve();
    });
  });

  const addr = server.address();
  actualPort = typeof addr === "object" && addr ? addr.port : port;
  return {
    port: actualPort,
    token,
    url: `http://127.0.0.1:${actualPort}/?token=${token}`,
    isAlive: () => !dead,
    close: () => {
      dead = true;
      narratorFrames.clear();
      for (const socket of openSockets) {
        try {
          socket.destroy();
        } catch {
          // Ignore socket destroy error
        }
      }
      openSockets.clear();
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
