import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { stripFencedCodeBlocks } from "../core/mentions.js";
import { resolveSafeWorkspacePath } from "../core/security.js";

/**
 * The board pane's file snapshot.
 *
 * `assets/colony_board/app.js` and `hive.js` read the `/api/colony` snapshot
 * payload produced by this module. They expect:
 *
 *   snap.view = { exists, dir, source, json, jsonMtime, jsonError,
 *                 html, htmlKey, htmlMtime, htmlError }
 *   snap.raw  = { board, members, view }
 *
 * This module produces exactly that shape from the colony directory. It is the
 * single owner of the view/raw contract: `src/board/server.ts` must not assemble
 * these fields itself, and must not read the files directly.
 */

/** Same cap the sidecar applies to view.json / view.html. */
export const VIEW_MAX_BYTES = 64 * 1024;

/** Bytes of board.jsonl kept for the Raw tab (the newest posts). */
export const RAW_TAIL_BYTES = 64 * 1024;

/** Maximum size for a single screenshot reel frame served by `/api/frame`. */
export const MAX_FRAME_BYTES = 10 * 1024 * 1024;

/** Maximum number of frames returned in the screenshot progress reel. */
export const MAX_FRAMES = 24;

/** Allowed image extensions for screenshot progress reel frames. */
export const FRAME_MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

export interface ScreenshotFrame {
  path: string;
  seq: number;
  caption: string;
}

/**
 * Hosts a narrator `url` action may open. The sidecar starts from this list and
 * appends `url_hosts.json`; this plugin ships neither that file nor narrator
 * writes, so the built-in list is the whole allowlist.
 */
export const DEFAULT_URL_HOSTS: readonly string[] = ["docs.google.com"];

export type ViewJsonError = "" | "too_large" | "invalid";
export type ViewHtmlError = "" | "too_large" | "empty";

export interface ColonyViewSnapshot {
  /** True when the narrator has written view.json or view.html. */
  exists: boolean;
  dir: string;
  source: "colony";
  json: unknown;
  jsonMtime: number;
  jsonError: ViewJsonError;
  html: string | null;
  /** Changes exactly when view.html does, so the UI rebuilds the frame only then. */
  htmlKey: string;
  htmlMtime: number;
  htmlError: ViewHtmlError;
}

export interface ColonyRawSnapshot {
  board: string;
  members: string;
  view: string;
}

export interface ColonyFileSnapshot {
  view: ColonyViewSnapshot;
  raw: ColonyRawSnapshot;
}

interface CachedFile {
  /** File size in bytes, or -1 when the file is missing/unreadable. */
  size: number;
  /** File contents, or null when the file is missing or over the cap. */
  text: string | null;
  mtime: number;
  tooLarge: boolean;
}

const MISSING: CachedFile = { size: -1, text: null, mtime: 0, tooLarge: false };

function readCached(filePath: string, maxBytes: number): CachedFile {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return MISSING;
    if (stat.size > maxBytes) {
      return { size: stat.size, text: null, mtime: stat.mtimeMs, tooLarge: true };
    }
    return { size: stat.size, text: readFileSync(filePath, "utf8"), mtime: stat.mtimeMs, tooLarge: false };
  } catch {
    return MISSING;
  }
}

function readTail(filePath: string, maxBytes: number): string {
  let fd: number | undefined;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return "";
    const length = Math.min(stat.size, maxBytes);
    const buffer = Buffer.alloc(length);
    fd = openSync(filePath, "r");
    const read = readSync(fd, buffer, 0, length, stat.size - length);
    const text = buffer.subarray(0, read).toString("utf8");
    if (read >= stat.size) return text;
    // The tail began mid-line. Drop that partial first line where possible,
    // but keep an oversized final line whose only newline is its trailing terminator.
    const newline = text.indexOf("\n");
    const trailingTerminatorStart = text.endsWith("\r\n")
      ? text.length - 2
      : text.endsWith("\n")
        ? text.length - 1
        : text.length;
    return newline >= 0 && newline < trailingTerminatorStart ? text.slice(newline + 1) : text;
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort close; the read result is still usable.
      }
    }
  }
}

function parseViewJson(file: CachedFile): { json: unknown; jsonError: ViewJsonError } {
  if (file.size < 0) return { json: null, jsonError: "" };
  if (file.tooLarge || file.text === null) return { json: null, jsonError: "too_large" };
  try {
    const parsed = JSON.parse(file.text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { json: parsed, jsonError: "" };
    }
    return { json: null, jsonError: "invalid" };
  } catch {
    return { json: null, jsonError: "invalid" };
  }
}

function htmlErrorOf(file: CachedFile): ViewHtmlError {
  if (file.tooLarge) return "too_large";
  if (file.size >= 0 && !(file.text ?? "").trim()) return "empty";
  return "";
}

/**
 * Read the narrator view files (`view.json` / `view.html`) for one colony directory.
 *
 * Never throws: an unreadable or oversized file degrades to the error codes the
 * pane already knows how to display.
 */
export function readColonyViewSnapshot(colonyDir: string): ColonyViewSnapshot {
  const viewJsonFile = readCached(join(colonyDir, "view.json"), VIEW_MAX_BYTES);
  const viewHtmlFile = readCached(join(colonyDir, "view.html"), VIEW_MAX_BYTES);
  const { json, jsonError } = parseViewJson(viewJsonFile);
  const htmlError = htmlErrorOf(viewHtmlFile);

  return {
    exists: viewJsonFile.size >= 0 || viewHtmlFile.size >= 0,
    dir: colonyDir,
    source: "colony",
    json,
    jsonMtime: viewJsonFile.size < 0 ? 0 : viewJsonFile.mtime,
    jsonError,
    html: htmlError ? null : viewHtmlFile.text,
    htmlKey: viewHtmlFile.size < 0 ? "" : `${colonyDir}|${viewHtmlFile.mtime}:${viewHtmlFile.size}`,
    htmlMtime: viewHtmlFile.size < 0 ? 0 : viewHtmlFile.mtime,
    htmlError,
  };
}

/**
 * Read the raw mirror files (`board.jsonl`, `members.json`, `view.json`) for one colony directory.
 *
 * Never throws: unreadable or oversized files degrade to empty strings.
 */
export function readColonyRawSnapshot(colonyDir: string): ColonyRawSnapshot {
  const viewJsonFile = readCached(join(colonyDir, "view.json"), VIEW_MAX_BYTES);
  const membersFile = readCached(join(colonyDir, "members.json"), VIEW_MAX_BYTES);
  return {
    board: readTail(join(colonyDir, "board.jsonl"), RAW_TAIL_BYTES),
    members: membersFile.text ?? "",
    view: viewJsonFile.text ?? "",
  };
}

/**
 * Read the narrator files and the raw mirrors for one colony directory.
 *
 * Never throws: an unreadable or oversized file degrades to the error codes the
 * pane already knows how to display.
 */
export function readColonyFileSnapshot(colonyDir: string): ColonyFileSnapshot {
  return {
    view: readColonyViewSnapshot(colonyDir),
    raw: readColonyRawSnapshot(colonyDir),
  };
}

const SCREENSHOT_LINE_RE = /^\s*Screenshot:\s*([^|\r\n]+?)(?:\s*\|\s*([^\r\n]+))?\s*$/i;

function frameMimeForPath(filePath: string): string | undefined {
  const ext = extname(filePath).toLowerCase();
  return Object.prototype.hasOwnProperty.call(FRAME_MIME_TYPES, ext) ? FRAME_MIME_TYPES[ext] : undefined;
}

/**
 * Extract valid workspace-relative screenshot frames from board posts.
 * Skips CommonMark fenced code blocks, invalid/escaping/protected paths,
 * non-image extensions, non-files, empty files, and files over `MAX_FRAME_BYTES`.
 * Deduplicates by normalized POSIX path (keeping the newest seq/caption) and
 * returns at most `MAX_FRAMES` entries in chronological order.
 */
export function extractScreenshotFrames(
  posts: Array<{ colony_seq: number; body: string }>,
  workspaceRoot: string,
): ScreenshotFrame[] {
  if (!workspaceRoot) return [];
  const byPath = new Map<string, ScreenshotFrame>();

  for (const post of posts) {
    if (!post.body) continue;
    const lines = stripFencedCodeBlocks(post.body).split(/\r?\n/);

    for (const line of lines) {
      const match = SCREENSHOT_LINE_RE.exec(line);
      if (!match) continue;
      const rawPath = match[1].trim();
      const caption = (match[2] ?? "").trim();
      if (!rawPath) continue;

      let relPath: string;
      try {
        relPath = resolveSafeWorkspacePath(workspaceRoot, rawPath);
      } catch {
        continue;
      }
      if (!relPath || !frameMimeForPath(relPath)) continue;

      const fullPath = join(workspaceRoot, relPath);
      try {
        const stat = statSync(fullPath);
        if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_FRAME_BYTES) continue;
      } catch {
        continue;
      }

      const normalizedPath = `/${relPath.replace(/\\/g, "/").replace(/^\/+/, "")}`;
      const existing = byPath.get(normalizedPath);
      if (!existing || post.colony_seq >= existing.seq) {
        byPath.set(normalizedPath, {
          path: normalizedPath,
          seq: post.colony_seq,
          caption,
        });
      }
    }
  }

  const ordered = Array.from(byPath.values()).sort((a, b) => a.seq - b.seq);
  return ordered.length > MAX_FRAMES ? ordered.slice(ordered.length - MAX_FRAMES) : ordered;
}

/**
 * Safely read an image frame from inside `workspaceRoot`.
 * Returns `{ bytes, mime }` or `null` if the path is invalid, escapes the
 * workspace, uses a disallowed extension, is not a regular file, or exceeds `MAX_FRAME_BYTES`.
 */
export function readColonyFrame(
  workspaceRoot: string,
  requestedPath: string,
): { bytes: Buffer; mime: string } | null {
  if (!workspaceRoot || typeof requestedPath !== "string") return null;
  const trimmed = requestedPath.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.startsWith("//") || trimmed.includes("\\")) {
    return null;
  }

  const relInput = trimmed.replace(/^\/+/, "");
  if (!relInput) return null;

  let relPath: string;
  try {
    relPath = resolveSafeWorkspacePath(workspaceRoot, relInput);
  } catch {
    return null;
  }
  if (!relPath) return null;

  const mime = frameMimeForPath(relPath);
  if (!mime) return null;

  const fullPath = join(workspaceRoot, relPath);
  try {
    const stat = statSync(fullPath);
    if (!stat.isFile() || stat.size > MAX_FRAME_BYTES) return null;
    return { bytes: readFileSync(fullPath), mime };
  } catch {
    return null;
  }
}
