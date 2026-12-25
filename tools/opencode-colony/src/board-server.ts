import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_URL_HOSTS, readColonyFileSnapshot } from "./board-snapshot.js";
import type { ColonyBoardDB } from "./db.js";
import { formatModelSpec, parseModelSpec, type AvailableModelEntry } from "./models.js";
import type { BoardPostRow, ColonyRow, ColonyTaskRow, MemberRole, MemberRow } from "./types.js";

export interface BoardServerDeps {
  db: ColonyBoardDB;
  getAvailableModels: () => Promise<{ defaultModel?: { providerID: string; modelID: string }; models: AvailableModelEntry[] }>;
  switchMemberModel: (colonyId: string, memberName: string, model?: string, variant?: string) => Promise<unknown>;
  setRoleModelDefault: (role: MemberRole, spec: string) => void;
  getRoleModelDefaults: () => Partial<Record<MemberRole, string>>;
}

export interface BoardServerHandle {
  url: string;
  port: number;
  token: string;
  isAlive: () => boolean;
  close: () => Promise<void>;
}

const MAX_BODY_BYTES = 65_536;
const __dirname = dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = join(__dirname, "..", "assets", "colony_board");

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

// Applied to every response (JSON, preload.js, static assets, 404s, auth failures).
// The bootstrap URL carries `?token=` once; it is exchanged for an HttpOnly
// cookie and the redirect drops it, so never leak it via Referer either.
const BASE_RESPONSE_HEADERS: Record<string, string> = {
  "Content-Security-Policy": CSP_HEADER,
  "Referrer-Policy": "no-referrer",
};

const VALID_ROLE_KEYS = new Set<MemberRole>(["coordinator", "worker", "verifier", "monitor", "narrator"]);

export interface SynthesizePlanArgs {
  colony: Pick<ColonyRow, "title" | "objective" | "status">;
  members: Array<Pick<MemberRow, "id" | "name" | "role" | "state" | "brief">>;
  dbTasks: Array<Pick<ColonyTaskRow, "id" | "label" | "status" | "assignee_member_id" | "assignee_name">>;
  posts: Array<Pick<BoardPostRow, "colony_seq" | "author_name" | "body">>;
}

export interface SynthesizedColonyPlan {
  goal: { title: string; line: string };
  threads: Array<{
    id: string;
    title: string;
    goal: string;
    outcome: string;
    tasks: string[];
  }>;
  tasks: Record<string, string>;
}

function clipText(text: string, maxLen: number): string {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  const slice = clean.slice(0, Math.max(1, maxLen - 1));
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxLen * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[,;:.–—-]+$/, "").trimEnd()}…`;
}

function shortTitle(text: string, maxLen = 40): string {
  return clipText(String(text ?? "").replace(/^\s*(?:[-*]|#+|\d+\.)\s+/, "").replace(/\*\*|__|`/g, ""), maxLen);
}

function cleanBriefTitle(brief: string, memberName: string): string {
  const raw = String(brief ?? "").trim();
  if (!raw) return "";
  const escapedName = memberName.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
  let s = raw
    .replace(/^\s*(?:\*\*|\*|`|_)?(?:you\s+(?:are|own|handle|drive|run|lead|manage)|your\s+(?:role|job|task|assignment|goal|focus)\s+is(?:\s+to)?|assignment\s*:|role\s*:|task\s*:)\s*/i, "");
  if (escapedName) {
    s = s.replace(new RegExp(`^[\`'"*]*@?${escapedName}(?![\\w-])[\`'"*]*\\s*(?:[,.:;–—-]|\\bis\\b)?\\s*`, "i"), "");
  }
  s = s
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .split(/(?<=[.!?])\s+|\r?\n/)[0] ?? "";
  s = s
    .replace(/^(?:responsible\s+for|tasked\s+with|assigned\s+to|in\s+charge\s+of)\s+/i, "")
    .replace(/^(?:the|a|an|this\s+colony's)\s+/i, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.+$/, "");
  if (!s) return "";
  return clipText(s.charAt(0).toUpperCase() + s.slice(1), 80);
}

function extractThreadOutcome(
  posts: Array<Pick<BoardPostRow, "colony_seq" | "author_name" | "body">>,
  memberNames: Set<string>,
  verifierNames: Set<string>,
): string {
  if (memberNames.size === 0 || posts.length === 0) return "";
  for (let i = posts.length - 1; i >= 0; i--) {
    const p = posts[i];
    if (!memberNames.has(p.author_name)) continue;
    const body = String(p.body ?? "").trim();
    if (!body) continue;
    const isVerifier = verifierNames.has(p.author_name);
    const hasDone = /(?:^|[\s*`_])\[done\](?:[\s*`_:,.\-–—]|$)/i.test(body);
    const hasPass = isVerifier
      ? /\b(?:PASS(?:ED)?|VERIFIED)\b/i.test(body)
      : /^(?:@[#A-Za-z0-9_-]+[\s,:–—-]*)*(?:\*\*|\*|`|_)*(?:PASS(?:ED)?|VERIFIED)\b/.test(body);
    if (!hasDone && !hasPass) continue;
    const cleaned = body
      .replace(/^\s*(?:@[#A-Za-z0-9_-]+[\s,:–—-]*)+/, "")
      .replace(/^(?:\*\*|\*|`|_)*\[(?:done|verify)\](?:\*\*|\*|`|_)*[\s:,.\-–—]*/i, "")
      .replace(/^\s*(?:[-*]|#+)\s+/gm, "")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/__([^_]+)__/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned) return clipText(cleaned, 120);
  }
  return "";
}

export function synthesizeColonyPlan(args: SynthesizePlanArgs): SynthesizedColonyPlan {
  const { colony, members, dbTasks, posts } = args;
  const title = (colony.title ?? "").trim() || "Colony";
  const objective = (colony.objective ?? "").trim();
  const teamWorkers = members.filter(
    (m) => m.role !== "coordinator" && m.role !== "monitor" && m.role !== "narrator",
  );
  const verifierNames = new Set(teamWorkers.filter((m) => m.role === "verifier").map((m) => m.name));
  const memberNameById = new Map(members.map((m) => [m.id, m.name]));

  let goalLine = "";
  if (objective && objective.toLowerCase() !== title.toLowerCase()) {
    goalLine = clipText(objective, 140);
  } else if (dbTasks.length > 0) {
    const labels = dbTasks.slice(0, 3).map((t) => shortTitle(t.label, 36));
    const more = dbTasks.length > 3 ? `, +${dbTasks.length - 3} more` : "";
    goalLine = clipText(`${dbTasks.length} ${dbTasks.length === 1 ? "task" : "tasks"} · ${labels.join(", ")}${more}`, 140);
  } else if (teamWorkers.length > 0) {
    const active = teamWorkers.filter((m) => m.state === "working");
    const listed = (active.length > 0 ? active : teamWorkers).slice(0, 4).map((m) => `@${m.name}`).join(", ");
    const countLabel = active.length > 0
      ? `${active.length} active`
      : `${teamWorkers.length} ${teamWorkers.length === 1 ? "worker" : "workers"}`;
    goalLine = clipText(`${countLabel} · ${listed}`, 140);
  }

  const tasksMap: Record<string, string> = {};
  for (const m of teamWorkers) {
    const assigned = dbTasks.filter(
      (t) => t.assignee_member_id === m.id || (t.assignee_name != null && t.assignee_name === m.name),
    );
    const taskTitle = assigned.length > 0
      ? shortTitle(assigned[0].label, 80)
      : cleanBriefTitle(m.brief, m.name) || (m.role === "verifier" ? "Independent verification" : "");
    if (taskTitle) tasksMap[m.name] = taskTitle;
  }

  const threads: SynthesizedColonyPlan["threads"] = [];
  if (dbTasks.length > 0) {
    const assignedIds = new Set<string>();
    const assignedNames = new Set<string>();
    for (const t of dbTasks) {
      if (t.assignee_member_id) assignedIds.add(t.assignee_member_id);
      if (t.assignee_name) assignedNames.add(t.assignee_name);
    }

    const resolveTaskAssignee = (t: SynthesizePlanArgs["dbTasks"][number]): string | undefined =>
      t.assignee_name || (t.assignee_member_id ? memberNameById.get(t.assignee_member_id) : undefined);

    for (const t of dbTasks.slice(0, 6)) {
      const assignee = resolveTaskAssignee(t);
      const authorSet = new Set<string>(assignee ? [assignee] : []);
      threads.push({
        id: `task-thread-${t.id}`,
        title: shortTitle(t.label, 40),
        goal: clipText(t.label, 100),
        outcome: extractThreadOutcome(posts, authorSet, verifierNames),
        tasks: [`task-${t.id}`],
      });
    }

    if (dbTasks.length > 6) {
      const overflow = dbTasks.slice(6);
      const overflowAuthors = new Set<string>();
      for (const t of overflow) {
        const assignee = resolveTaskAssignee(t);
        if (assignee) overflowAuthors.add(assignee);
      }
      threads.push({
        id: "task-thread-more",
        title: `Remaining tasks (${overflow.length})`,
        goal: clipText(overflow.map((t) => t.label).slice(0, 3).join(", "), 100),
        outcome: extractThreadOutcome(posts, overflowAuthors, verifierNames),
        tasks: overflow.map((t) => `task-${t.id}`),
      });
    }

    const unassigned = teamWorkers.filter(
      (m) => !assignedIds.has(m.id) && !assignedNames.has(m.name),
    );
    const unassignedVerifiers = unassigned.filter((m) => m.role === "verifier");
    const unassignedSupport = unassigned.filter((m) => m.role !== "verifier");

    if (unassignedVerifiers.length > 0) {
      const names = unassignedVerifiers.map((m) => m.name);
      const goal = unassignedVerifiers.map((m) => tasksMap[m.name]).find(Boolean) || "Independent verification";
      threads.push({
        id: "thread-verification",
        title: "Verification",
        goal: clipText(goal, 100),
        outcome: extractThreadOutcome(posts, new Set(names), verifierNames),
        tasks: names,
      });
    }
    if (unassignedSupport.length > 0) {
      const names = unassignedSupport.map((m) => m.name);
      const goal = unassignedSupport.map((m) => tasksMap[m.name]).find(Boolean) || "";
      threads.push({
        id: "thread-support",
        title: "Support",
        goal: clipText(goal, 100),
        outcome: extractThreadOutcome(posts, new Set(names), verifierNames),
        tasks: names,
      });
    }
  } else if (teamWorkers.length > 0) {
    for (const m of teamWorkers.slice(0, 6)) {
      const taskTitle = tasksMap[m.name] || "";
      threads.push({
        id: `worker-thread-${m.name}`,
        title: shortTitle(taskTitle || (m.role === "verifier" ? "Verification" : m.name), 40),
        goal: clipText(taskTitle, 100),
        outcome: extractThreadOutcome(posts, new Set([m.name]), verifierNames),
        tasks: [m.name],
      });
    }
    if (teamWorkers.length > 6) {
      const overflow = teamWorkers.slice(6);
      const names = overflow.map((m) => m.name);
      threads.push({
        id: "worker-thread-more",
        title: `Additional workers (${overflow.length})`,
        goal: clipText(names.map((n) => `@${n}`).slice(0, 4).join(", "), 100),
        outcome: extractThreadOutcome(posts, new Set(names), verifierNames),
        tasks: names,
      });
    }
  }

  return {
    goal: { title, line: goalLine },
    threads,
    tasks: tasksMap,
  };
}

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
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      if (url.startsWith('/api/') || url.startsWith(window.location.origin + '/api/')) {
        const headers = new Headers(init.headers || (typeof input !== 'string' && input.headers) || undefined);
        if (!headers.has('Authorization')) headers.set('Authorization', 'Bearer ' + token);
        if (init.method && init.method.toUpperCase() === 'POST' && !headers.has('Content-Type')) {
          headers.set('Content-Type', 'application/json');
        }
        return origFetch(input, { ...init, headers });
      }
      return origFetch(input, init);
    };
  }
  window.sidecar = window.sidecar || {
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
})();
`;

export async function startBoardServer(deps: BoardServerDeps, port = 0): Promise<BoardServerHandle> {
  const token = randomBytes(24).toString("hex");
  let actualPort = port;
  let dead = false;
  const openSockets = new Set<Socket>();

  const server: Server = createServer(async (req, res) => {
    try {
      if (!isAllowedHost(req.headers.host, actualPort)) {
        return sendJson(res, 403, { ok: false, error: "Forbidden host" });
      }
      if (!isAllowedOrigin(req.headers.origin, actualPort)) {
        return sendJson(res, 403, { ok: false, error: "Forbidden origin" });
      }

      const reqUrl = new URL(req.url ?? "/", `http://127.0.0.1:${actualPort}`);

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
        const colonyIdParam = reqUrl.searchParams.get("colonyId");
        const conversationIdParam = reqUrl.searchParams.get("conversationId");
        const etagParam = reqUrl.searchParams.get("etag");
        const activeColonies = deps.db.getActiveColonies();
        const convMember = conversationIdParam ? deps.db.getLatestMemberBySession(conversationIdParam) : undefined;
        const colony = colonyIdParam
          ? deps.db.getColony(colonyIdParam)
          : convMember
            ? deps.db.getColony(convMember.colony_id)
            : activeColonies[0];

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
        if (convMember && convMember.role !== "coordinator" && convMember.role !== "monitor" && convMember.role !== "narrator") {
          const allowedChannels = new Set(deps.db.getMemberChannels(colony.id, convMember.id));
          unseen = rawPosts
            .filter((p) => p.channel !== "main" && !allowedChannels.has(p.channel))
            .map((p) => p.colony_seq);
          posts = rawPosts.filter((p) => p.channel === "main" || allowedChannels.has(p.channel));
        }

        const postCounts = new Map<string, number>();
        const edgeMap = new Map<string, { from: string; to: string; count: number; viaAll: boolean }>();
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
            const key = `${p.author_name}->${target}`;
            const cur = edgeMap.get(key) ?? { from: p.author_name, to: target, count: 0, viaAll: false };
            cur.count += 1;
            cur.viaAll = false;
            edgeMap.set(key, cur);
          }
        }

        const catalog = await deps.getAvailableModels();
        const colonyDir = deps.db.getColonyDir(colony.id);
        const files = readColonyFileSnapshot(colonyDir);
        const planJson = readJsonFileSafe(join(colonyDir, "plan.json"));
        const effectivePlan =
          planJson ??
          synthesizeColonyPlan({
            colony,
            members,
            dbTasks,
            posts,
          });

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
          systemAttention: [],
          channels: channels.filter((c) => c.name !== "main"),
          tasks: dbTasks.map((t) => ({
            id: t.id,
            seq: t.seq,
            label: t.label,
            status: t.status,
            assignee: t.assignee_name,
          })),
          members: members.map((m) => ({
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
            workspaceDir: m.workspace_dir,
            channels: deps.db.getMemberChannels(colony.id, m.id),
            wakeMode: m.wake_mode,
            steps: m.steps,
            posts: postCounts.get(m.name) ?? 0,
            activity: m.activity,
            brief: m.brief,
            assignedTasks: dbTasks.filter((t) => t.assignee_member_id === m.id).map((t) => t.label),
            unread: Math.max(0, head - m.last_read_seq),
            lastReadSeq: m.last_read_seq,
            lastPostSeq: m.last_post_seq,
          })),
          messages: posts.map((p) => {
            const mentions = safeParseStringArray(p.mentions_json);
            const channelMentions = safeParseStringArray(p.channel_mentions_json);
            return {
              seq: p.colony_seq,
              channel: p.channel,
              agent: p.author_name,
              author: p.author_name,
              mentions,
              via_channel: channelMentions,
              channelMentions,
              all: p.is_all === 1,
              isAll: p.is_all === 1,
              text: p.body,
              ts: p.created_at,
              time: new Date(p.created_at).toISOString(),
            };
          }),
          edges: Array.from(edgeMap.values()),
          view: files.view,
          plan: effectivePlan,
          dir: colonyDir,
          raw: files.raw,
          urlHosts: [...DEFAULT_URL_HOSTS],
          frames: [],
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
        let spec: string;
        try {
          const parsed = parseModelSpec(rawSpec);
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
        if (filePath.startsWith(ASSETS_DIR) && existsSync(filePath)) {
          const ext = extname(filePath).toLowerCase();
          const mime = MIME_TYPES[ext] ?? "application/octet-stream";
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
