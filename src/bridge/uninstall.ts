import { execFileSync } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, linkSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  UninstallCategoryId,
  UninstallPlan,
  UninstallPlanCategory,
  UninstallPlanItem,
  UninstallResult,
  UninstallSelection,
  UninstallVerificationCheck,
} from "./rpc.js";

export interface UninstallEnvOptions {
  homeDir?: string;
  tempDir?: string;
  workspaceRoot?: string;
  pluginRoot?: string;
  globalConfigDirs?: string[];
  boardUrl?: string;
}

export function stripJsonComments(raw: string): string {
  const input = raw.replace(/^\uFEFF/, "");
  let out = "";
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1];

    if (inLineComment) {
      if (ch === "\n" || ch === "\r") {
        inLineComment = false;
        out += ch;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }

    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }

    out += ch;
  }

  // Strip trailing commas before } or ] outside strings
  let cleaned = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === "}" || out[j] === "]") {
        continue;
      }
    }
    cleaned += ch;
  }

  return cleaned;
}

export function hasJsonComments(raw: string): boolean {
  const input = raw.replace(/^\uFEFF/, "");
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "/" && (next === "/" || next === "*")) {
      return true;
    }
  }
  return false;
}

export function sha256Hex(raw: string | Buffer): string {
  return createHash("sha256").update(raw).digest("hex");
}

/** Write a backup without overwriting an existing file: tries `<path>.bak`,
 * then `<path>.bak.1`, `.2`, ... exclusively (flag "wx"). */
export function writeBackupExclusive(backupPath: string, data: string | Buffer): string {
  for (let attempt = 0; attempt < 100; attempt++) {
    const candidate = attempt === 0 ? backupPath : `${backupPath}.${attempt}`;
    try {
      writeFileSync(candidate, data, { flag: "wx" });
      return candidate;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
    }
  }
  throw new Error(`Could not create backup ${backupPath}: too many existing backups`);
}

export function backupConfigIfCommented(
  configPath: string,
  raw: string,
  rawBytes?: Buffer,
): string | null {
  if (!configPath.toLowerCase().endsWith(".jsonc") && !hasJsonComments(raw)) {
    return null;
  }
  // Write the original bytes when available so non-UTF8 comment bytes are
  // preserved exactly; decoded text is only for comment detection.
  return writeBackupExclusive(`${configPath}.bak`, rawBytes ?? raw);
}

export function formatLockedFolderHint(
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === "win32"
    ? `Remove locked folder after closing host: Remove-Item -Recurse -Force "${targetPath}"`
    : `Remove locked folder after closing host: rm -rf "${targetPath}"`;
}

function collectRecordedRepoRoots(runtimeDataDir: string, currentWorkspaceRoot: string): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string) => {
    const trimmed = candidate.trim();
    if (!trimmed) return;
    const resolved = resolve(trimmed);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(resolved);
  };

  add(currentWorkspaceRoot);
  try {
    for (const entry of readdirSync(runtimeDataDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const markerPath = join(runtimeDataDir, entry.name, "repo-root.txt");
      if (!existsSync(markerPath)) continue;
      try {
        add(readFileSync(markerPath, "utf8"));
      } catch {
        // Ignore unreadable marker files
      }
    }
  } catch {
    // Ignore unreadable runtime data directory
  }
  return roots;
}

function samePath(a: string, b: string): boolean {
  const ra = canonicalPath(a);
  const rb = canonicalPath(b);
  return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function stripExtendedPathPrefix(p: string): string {
  if (p.startsWith("\\\\?\\UNC\\")) return `\\\\${p.slice(8)}`;
  if (p.startsWith("\\\\?\\")) return p.slice(4);
  return p;
}

function canonicalPath(path: string): string {
  // Bun's realpathSync preserves Windows 8.3 short names (e.g. RUNNER~1),
  // while realpathSync.native expands them to the long path git reports.
  try {
    return resolve(stripExtendedPathPrefix(realpathSync.native(path)));
  } catch {
    try {
      return resolve(stripExtendedPathPrefix(realpathSync(path)));
    } catch {
      return resolve(path);
    }
  }
}

function isStrictSubpath(parentDir: string, candidatePath: string): boolean {
  const parent = canonicalPath(parentDir);
  const candidate = canonicalPath(candidatePath);
  const rel = relative(parent, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../") && !isAbsolute(rel);
}

/**
 * A Colony registration points at the package root itself: a legacy root
 * whose final path segment is `opencode-colony`, or (via the resolved
 * check in `isColonyPluginEntry`) exactly `pluginRoot` under any name.
 * Matching any ancestor segment instead would misclassify unrelated
 * plugins registered inside a checkout named `opencode-colony`.
 */
function isColonyRootName(pathLike: string): boolean {
  const trimmed = pathLike.trim().replace(/[\\/]+$/, "");
  const segment = trimmed.split(/[\\/]/).pop() ?? "";
  return segment.toLowerCase() === "opencode-colony";
}

function isColonyPluginEntry(
  entry: unknown,
  opts?: { configPath?: string; pluginRoot?: string },
): boolean {
  const raw =
    typeof entry === "string"
      ? entry
      : entry && typeof entry === "object" && !Array.isArray(entry)
        ? ((entry as { package?: unknown; id?: unknown }).package ?? (entry as { id?: unknown }).id)
        : undefined;
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase().replace(/[\\/]+$/, "");
  if (lower === "opencode-colony" || lower === "local.opencode-colony") return true;

  const isFileUrl = /^file:\//i.test(trimmed);
  if (isFileUrl) {
    let resolvedPkg: string;
    try {
      resolvedPkg = resolve(fileURLToPath(trimmed));
    } catch {
      return false;
    }
    if (opts?.pluginRoot && samePath(resolvedPkg, opts.pluginRoot)) return true;
    return isColonyRootName(resolvedPkg);
  }

  const isAbsolutePath =
    trimmed.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\");
  if (isAbsolutePath) {
    const resolvedPkg = resolve(trimmed);
    if (opts?.pluginRoot && samePath(resolvedPkg, opts.pluginRoot)) return true;
    return isColonyRootName(resolvedPkg);
  }

  const isRelativePath =
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed.startsWith(".\\") ||
    trimmed.startsWith("..\\");
  if (isRelativePath) {
    if (opts?.configPath) {
      const resolvedPkg = resolve(dirname(opts.configPath), trimmed);
      if (opts.pluginRoot && samePath(resolvedPkg, opts.pluginRoot)) return true;
      return isColonyRootName(resolvedPkg);
    }
    return isColonyRootName(trimmed);
  }

  return false;
}

export function removeColonyFromConfigContent(
  raw: string,
  opts?: { configPath?: string; pluginRoot?: string },
): {
  changed: boolean;
  emptyAfter: boolean;
  nextContent: string;
} {
  const parsed = JSON.parse(stripJsonComments(raw)) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { changed: false, emptyAfter: false, nextContent: raw };
  }

  let changed = false;
  for (const key of ["plugins", "plugin"] as const) {
    const arr = parsed[key];
    if (Array.isArray(arr)) {
      const filtered = arr.filter((item) => !isColonyPluginEntry(item, opts));
      if (filtered.length !== arr.length) {
        parsed[key] = filtered;
        changed = true;
      }
    }
  }

  if (!changed) {
    return { changed: false, emptyAfter: false, nextContent: raw };
  }

  const remainingKeys = Object.keys(parsed).filter((k) => {
    if (k === "$schema") return false;
    if ((k === "plugins" || k === "plugin") && Array.isArray(parsed[k]) && (parsed[k] as unknown[]).length === 0) {
      return false;
    }
    return true;
  });

  return {
    changed: true,
    emptyAfter: remainingKeys.length === 0,
    nextContent: JSON.stringify(parsed, null, 2) + "\n",
  };
}

function getDirSizeBounded(dirPath: string, maxEntries = 4000): number {
  let total = 0;
  let seen = 0;
  const stack = [dirPath];
  while (stack.length > 0 && seen < maxEntries) {
    const cur = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (seen >= maxEntries) break;
      seen++;
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          total += statSync(full).size;
        } catch {
          // Ignore stat failures
        }
      }
    }
  }
  return total;
}

function runGit(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

function listColonyWorktrees(workspaceRoot: string, runtimeDataDir: string): Array<{ path: string; branch?: string }> {
  const out = runGit(workspaceRoot, ["worktree", "list", "--porcelain"]);
  if (!out) return [];
  const results: Array<{ path: string; branch?: string }> = [];
  let curPath: string | null = null;
  let curBranch: string | undefined;
  let stanzaIndex = 0;

  const flush = () => {
    if (!curPath) return;
    const isMainWorktree = stanzaIndex === 0;
    stanzaIndex++;
    const norm = curPath.replace(/\\/g, "/");
    if (!isMainWorktree && !samePath(curPath, workspaceRoot) && isStrictSubpath(runtimeDataDir, curPath) &&
        (norm.includes(".opencode-colony") || (curBranch && curBranch.startsWith("refs/heads/colony/")))) {
      results.push({ path: curPath, branch: curBranch });
    }
    curPath = null;
    curBranch = undefined;
  };

  for (const line of out.split(/\r?\n/)) {
    if (!line.trim()) {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) {
      // Git for Windows reports forward-slash paths; normalize to native form.
      curPath = resolve(line.slice("worktree ".length).trim());
    } else if (line.startsWith("branch ")) {
      curBranch = line.slice("branch ".length).trim();
    }
  }
  flush();
  return results;
}

function listColonyBranches(workspaceRoot: string): string[] {
  const out = runGit(workspaceRoot, ["branch", "--list", "colony/*"]);
  if (!out) return [];
  return out
    .split(/\r?\n/)
    .map((l) => l.replace(/^[*+\s]+/, "").trim())
    .filter(Boolean);
}

function collectConfigCandidates(env: {
  homeDir: string;
  workspaceRoot: string;
  globalConfigDirs?: string[];
}): { globalFiles: string[]; projectFiles: string[] } {
  const globalDirs = env.globalConfigDirs ?? [
    join(env.homeDir, ".config", "opencode"),
    ...(process.platform === "win32" && process.env.APPDATA ? [join(process.env.APPDATA, "opencode")] : []),
  ];

  const seenGlobal = new Set<string>();
  const globalFiles: string[] = [];
  for (const dir of globalDirs) {
    for (const file of ["opencode.json", "opencode.jsonc"]) {
      const full = resolve(dir, file);
      const key = process.platform === "win32" ? full.toLowerCase() : full;
      if (!seenGlobal.has(key) && existsSync(full)) {
        seenGlobal.add(key);
        globalFiles.push(full);
      }
    }
  }

  const projectDirs = [env.workspaceRoot];
  try {
    for (const entry of readdirSync(env.workspaceRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".opencode") continue;
      projectDirs.push(join(env.workspaceRoot, entry.name));
    }
  } catch {
    // Ignore workspace scan errors
  }

  const seenProject = new Set<string>();
  const projectFiles: string[] = [];
  for (const dir of projectDirs) {
    for (const file of ["opencode.json", "opencode.jsonc"]) {
      const full = resolve(dir, ".opencode", file);
      const key = process.platform === "win32" ? full.toLowerCase() : full;
      if (!seenProject.has(key) && existsSync(full)) {
        seenProject.add(key);
        projectFiles.push(full);
      }
    }
  }

  return { globalFiles, projectFiles };
}

const COLONY_TEMP_ARTIFACTS = ["board.db", ".colony-dircopy", "members.json", "board.jsonl"] as const;

function hasColonyOwnershipArtifact(dir: string): boolean {
  return COLONY_TEMP_ARTIFACTS.some((name) => existsSync(join(dir, name)));
}

function listMatchingTempItems(tempDir: string): UninstallPlanItem[] {
  const items: UninstallPlanItem[] = [];
  let entries;
  try {
    entries = readdirSync(tempDir, { withFileTypes: true });
  } catch {
    return items;
  }

  for (const entry of entries) {
    const name = entry.name;
    const full = join(tempDir, name);
    // The OS temp root is shared. A colony-* directory is ours only when it
    // carries an artifact written by the runtime; a matching name alone is not
    // ownership evidence. Broad dump_*.ts / smoke*.ts patterns are deliberately
    // not swept from this shared root.
    const ownedColonyDir =
      entry.isDirectory() && /^colony-/i.test(name) && hasColonyOwnershipArtifact(full);
    const exactDebugFile = entry.isFile() && /^opencode-debug\.json$/i.test(name);
    if (!ownedColonyDir && !exactDebugFile) continue;

    items.push({
      path: full,
      kind: ownedColonyDir ? "delete-dir" : "delete-file",
      detail: ownedColonyDir ? "Verified colony temporary directory" : "Temporary debug file",
      sizeBytes: ownedColonyDir ? getDirSizeBounded(full, 500) : undefined,
    });
  }

  return items.sort((a, b) => a.path.localeCompare(b.path));
}

export function buildUninstallPlan(env?: UninstallEnvOptions): UninstallPlan {
  const homeDir = resolve(env?.homeDir ?? homedir());
  const tempDir = resolve(env?.tempDir ?? tmpdir());
  const defaultPluginRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
  const pluginRoot = resolve(env?.pluginRoot ?? defaultPluginRoot);
  const workspaceRoot = resolve(env?.workspaceRoot ?? process.cwd());
  const runtimeDataDir = join(homeDir, ".opencode-colony");

  // 1. Plugin registration
  const regItems: UninstallPlanItem[] = [];
  const { globalFiles, projectFiles } = collectConfigCandidates({
    homeDir,
    workspaceRoot,
    globalConfigDirs: env?.globalConfigDirs,
  });

  for (const cfgPath of globalFiles) {
    try {
      const raw = readFileSync(cfgPath, "utf8");
      const res = removeColonyFromConfigContent(raw, { configPath: cfgPath, pluginRoot });
      if (res.changed) {
        regItems.push({
          path: cfgPath,
          kind: "edit-config",
          detail: "Remove opencode-colony entry from global plugins list (keep other plugins intact)",
        });
      }
    } catch (err) {
      regItems.push({
        path: cfgPath,
        kind: "edit-config",
        detail: `Unreadable or unparseable config (${err instanceof Error ? err.message : String(err)})`,
      });
    }
  }

  for (const cfgPath of projectFiles) {
    try {
      const rawBytes = readFileSync(cfgPath);
      const raw = rawBytes.toString("utf8");
      const res = removeColonyFromConfigContent(raw, { configPath: cfgPath, pluginRoot });
      if (res.changed) {
        regItems.push({
          path: cfgPath,
          kind: res.emptyAfter ? "delete-file" : "edit-config",
          detail: res.emptyAfter
            ? "Delete project colony config (and remove empty .opencode/ directory)"
            : "Remove opencode-colony entry from project config",
          ...(res.emptyAfter ? { contentHash: sha256Hex(rawBytes) } : {}),
        });
      }
    } catch (err) {
      regItems.push({
        path: cfgPath,
        kind: "edit-config",
        detail: `Unreadable or unparseable config (${err instanceof Error ? err.message : String(err)})`,
      });
    }
  }

  // 2. Git worktrees & colony/* branches
  const gitItems: UninstallPlanItem[] = [];
  for (const wt of listColonyWorktrees(workspaceRoot, runtimeDataDir)) {
    gitItems.push({
      path: wt.path,
      kind: "git-worktree",
      detail: wt.branch ? `Remove worktree (${wt.branch.replace("refs/heads/", "")}) and prune` : "Remove colony worktree and prune",
    });
  }
  for (const br of listColonyBranches(workspaceRoot)) {
    gitItems.push({
      path: br,
      kind: "git-branch",
      detail: `Delete local branch ${br}`,
    });
  }

  // 3. Runtime data (~/.opencode-colony)
  const runtimeItems: UninstallPlanItem[] = [];
  if (existsSync(runtimeDataDir)) {
    let summary = "Colony SQLite DBs, WAL, worktrees, clones, and role-models.json";
    try {
      const entries = readdirSync(runtimeDataDir, { withFileTypes: true });
      const dirCount = entries.filter((e) => e.isDirectory()).length;
      const hasRoleModels = entries.some((e) => e.isFile() && e.name === "role-models.json");
      const parts: string[] = [];
      if (dirCount > 0) parts.push(`${dirCount} workspace hash dir${dirCount === 1 ? "" : "s"}`);
      if (hasRoleModels) parts.push("role-models.json");
      if (parts.length > 0) summary = parts.join(" + ");
    } catch {
      // Keep default summary
    }
    runtimeItems.push({
      path: runtimeDataDir,
      kind: "delete-dir",
      detail: summary,
      sizeBytes: getDirSizeBounded(runtimeDataDir),
    });
  }

  // 4. Build artifacts (node_modules, dist)
  const buildItems: UninstallPlanItem[] = [];
  for (const dirName of ["node_modules", "dist"] as const) {
    const target = join(pluginRoot, dirName);
    if (existsSync(target)) {
      buildItems.push({
        path: target,
        kind: "delete-dir",
        detail: dirName === "node_modules" ? "Installed plugin dependencies" : "Built Desktop GUI bundle (dist/)",
        sizeBytes: getDirSizeBounded(target),
      });
    }
  }

  // 5. Temporary files
  const tempItems = listMatchingTempItems(tempDir);

  const categories: UninstallPlanCategory[] = [
    {
      id: "pluginRegistration",
      title: "1. Plugin Registration & Configs",
      description: "Remove opencode-colony from global/project OpenCode configs (keeps other plugins intact).",
      defaultChecked: true,
      items: regItems,
    },
    {
      id: "gitWorktreesAndBranches",
      title: "2. Git Worktrees & Colony Branches",
      description: "Remove orphan colony worktrees, prune registrations, and delete colony/* branches.",
      defaultChecked: true,
      items: gitItems,
    },
    {
      id: "runtimeData",
      title: "3. Runtime Data (~/.opencode-colony)",
      description: "Delete SQLite board DBs, WAL files, worktrees, clones, and saved role-models.json.",
      defaultChecked: true,
      items: runtimeItems,
    },
    {
      id: "buildArtifacts",
      title: "4. Build Artifacts (node_modules & dist)",
      description: "Delete installed dependencies and any legacy dist build artifacts inside the plugin root.",
      defaultChecked: true,
      items: buildItems,
    },
    {
      id: "tempFiles",
      title: "5. Temporary Files",
      description: "Opt-in: delete only verified colony-* temp directories and exact opencode-debug.json files.",
      defaultChecked: false,
      items: tempItems,
    },
  ];

  const reloadCommands =
    process.platform === "win32"
      ? [
          "opencode reload",
          "opencode service restart",
          '& "$env:LOCALAPPDATA\\Programs\\opencode\\opencode.exe" reload',
        ]
      : ["opencode reload", "opencode service restart"];

  return {
    workspaceRoot,
    pluginRoot,
    runtimeDataDir,
    categories,
    preserved: [
      "Source files: {src,gui,test,assets,docs,scripts,index.ts,package.json,tsconfig.json,bun.lock}",
      "Repo context & docs: AGENTS.md, CLAUDE.md, README.md, .gitignore",
      "Existing backups in ~/.config/opencode/",
    ],
    reloadCommands,
  };
}

function normalizeSelection(selection?: Partial<UninstallSelection>): UninstallSelection {
  return {
    pluginRegistration: selection?.pluginRegistration === true,
    gitWorktreesAndBranches: selection?.gitWorktreesAndBranches === true,
    runtimeData: selection?.runtimeData === true,
    buildArtifacts: selection?.buildArtifacts === true,
    tempFiles: selection?.tempFiles === true,
  };
}

export async function verifyUninstall(
  plan: UninstallPlan,
  selectionInput?: Partial<UninstallSelection>,
  env?: UninstallEnvOptions,
): Promise<UninstallVerificationCheck[]> {
  const selection = normalizeSelection(selectionInput);
  const homeDir = resolve(env?.homeDir ?? homedir());
  const tempDir = resolve(env?.tempDir ?? tmpdir());
  const workspaceRoot = resolve(env?.workspaceRoot ?? plan.workspaceRoot);
  const checks: UninstallVerificationCheck[] = [];

  if (selection.pluginRegistration) {
    const { globalFiles, projectFiles } = collectConfigCandidates({
      homeDir,
      workspaceRoot,
      globalConfigDirs: env?.globalConfigDirs,
    });
    const lingering: string[] = [];
    const unreadable: string[] = [];
    for (const cfgPath of [...globalFiles, ...projectFiles]) {
      try {
        const res = removeColonyFromConfigContent(readFileSync(cfgPath, "utf8"), {
          configPath: cfgPath,
          pluginRoot: plan.pluginRoot,
        });
        if (res.changed) lingering.push(cfgPath);
      } catch (err) {
        unreadable.push(`${cfgPath} (${err instanceof Error ? err.message : String(err)})`);
      }
    }
    const passed = lingering.length === 0 && unreadable.length === 0;
    checks.push({
      id: "config_clean",
      label: "No opencode-colony config references",
      passed,
      detail: passed
        ? "All global and project configs clean"
        : [
            lingering.length > 0 ? `Still referenced in: ${lingering.join(", ")}` : "",
            unreadable.length > 0 ? `Unreadable/unparseable: ${unreadable.join(", ")}` : "",
          ]
            .filter(Boolean)
            .join("; "),
    });
  }

  if (selection.runtimeData) {
    const exists = existsSync(plan.runtimeDataDir);
    checks.push({
      id: "runtime_data_absent",
      label: "Runtime data directory removed",
      passed: !exists,
      detail: !exists ? `${plan.runtimeDataDir} absent` : `${plan.runtimeDataDir} still exists`,
    });
  }

  if (selection.gitWorktreesAndBranches) {
    const hasGit = existsSync(join(workspaceRoot, ".git"));
    const wtProbe = hasGit ? runGit(workspaceRoot, ["worktree", "list", "--porcelain"]) : "";
    const brProbe = hasGit ? runGit(workspaceRoot, ["branch", "--list", "colony/*"]) : "";
    const worktrees = wtProbe === null ? [] : listColonyWorktrees(workspaceRoot, plan.runtimeDataDir);
    const branches = brProbe === null ? [] : listColonyBranches(workspaceRoot);
    checks.push({
      id: "git_worktrees_clean",
      label: "No orphan colony worktrees",
      passed: wtProbe !== null && worktrees.length === 0,
      detail:
        wtProbe === null
          ? "git worktree probe failed"
          : worktrees.length === 0
            ? "git worktree list clean"
            : `Remaining: ${worktrees.map((w) => w.path).join(", ")}`,
    });
    checks.push({
      id: "git_branches_clean",
      label: "No colony/* git branches",
      passed: brProbe !== null && branches.length === 0,
      detail:
        brProbe === null
          ? "git branch probe failed"
          : branches.length === 0
            ? "git branch --list colony/* empty"
            : `Remaining: ${branches.join(", ")}`,
    });
  }

  if (selection.buildArtifacts) {
    const nmExists = existsSync(join(plan.pluginRoot, "node_modules"));
    const distExists = existsSync(join(plan.pluginRoot, "dist"));
    checks.push({
      id: "build_artifacts_absent",
      label: "Build artifacts (node_modules & dist) removed",
      passed: !nmExists && !distExists,
      detail:
        !nmExists && !distExists
          ? "node_modules and dist absent"
          : `Still present: ${[nmExists ? "node_modules" : "", distExists ? "dist" : ""].filter(Boolean).join(", ")}`,
    });
  }

  if (selection.tempFiles) {
    const remaining = listMatchingTempItems(tempDir);
    checks.push({
      id: "temp_files_clean",
      label: "Temporary colony/opencode files removed",
      passed: remaining.length === 0,
      detail: remaining.length === 0 ? "Temp directory clean" : `Remaining: ${remaining.map((r) => basename(r.path)).join(", ")}`,
    });
  }

  if (selection.runtimeData && env?.boardUrl) {
    let alive = false;
    let origin: string | undefined;
    try {
      const parsedUrl = new URL(env.boardUrl);
      origin = parsedUrl.origin;
      const probeUrl = new URL("/preload.js", parsedUrl.origin).toString();
      const res = await fetch(probeUrl, {
        signal: AbortSignal.timeout(1500),
      });
      // Any HTTP response (200, 401, 404, ...) proves the server is still
      // listening; only a thrown network/timeout error means it is gone.
      alive = true;
      await res.body?.cancel().catch(() => {});
    } catch {
      alive = false;
    }
    checks.push({
      id: "board_server_dead",
      label: "Board server stopped",
      passed: !alive,
      detail: !alive ? "Board server unreachable (stopped)" : `Board server still responding at ${origin}`,
    });
  }

  return checks;
}

export async function executeUninstallPlan(
  plan: UninstallPlan,
  selectionInput?: Partial<UninstallSelection> & { removeSource?: boolean },
  hooks?: {
    beforeRuntimeDataDelete?: () => Promise<void> | void;
    env?: UninstallEnvOptions;
  },
): Promise<UninstallResult> {
  const selection = normalizeSelection(selectionInput);
  const removed: string[] = [];
  const edited: string[] = [];
  const skipped: string[] = [];
  const errors: string[] = [];
  const nextSteps: string[] = [];

  const categoryMap = new Map<UninstallCategoryId, UninstallPlanCategory>(
    plan.categories.map((c) => [c.id, c]),
  );

  // 1. Git worktrees & branches first (before deleting ~/.opencode-colony directories)
  const gitCat = categoryMap.get("gitWorktreesAndBranches");
  if (gitCat) {
    if (!selection.gitWorktreesAndBranches) {
      for (const item of gitCat.items) skipped.push(item.path);
    } else {
      for (const item of gitCat.items) {
        if (item.kind === "git-worktree") {
          if (samePath(item.path, plan.workspaceRoot) || !isStrictSubpath(plan.runtimeDataDir, item.path)) {
            errors.push(`Worktree ${item.path}: refused unsafe deletion outside runtime data directory`);
            continue;
          }
          try {
            execFileSync("git", ["worktree", "remove", "--force", item.path], {
              cwd: plan.workspaceRoot,
              stdio: ["ignore", "pipe", "pipe"],
            });
            removed.push(item.path);
          } catch {
            try {
              if (existsSync(item.path)) {
                rmSync(item.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
              }
              removed.push(item.path);
            } catch (err) {
              errors.push(`Worktree ${item.path}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }
      }
      if (gitCat.items.some((i) => i.kind === "git-worktree")) {
        runGit(plan.workspaceRoot, ["worktree", "prune"]);
      }
      for (const item of gitCat.items) {
        if (item.kind === "git-branch") {
          try {
            execFileSync("git", ["branch", "-D", item.path], {
              cwd: plan.workspaceRoot,
              stdio: ["ignore", "pipe", "pipe"],
            });
            removed.push(`branch:${item.path}`);
          } catch (err) {
            errors.push(`Branch ${item.path}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
    }
  }

  // 2. Plugin registration & project configs
  const regCat = categoryMap.get("pluginRegistration");
  if (regCat) {
    if (!selection.pluginRegistration) {
      for (const item of regCat.items) skipped.push(item.path);
    } else {
      for (const item of regCat.items) {
        if (!existsSync(item.path)) continue;
        try {
          // Recompute from current contents: the plan's delete-file/edit-config
          // classification may be stale (e.g. config changed after preview).
          // Re-read until stable (bounded) so a concurrent write landing
          // between the first read and the mutation is recomputed, not lost.
          // Reads are byte-based so hashing/backups never mangle bytes that
          // UTF-8 decoding would alter; ENOENT on a read means the config
          // vanished mid-flight and is treated as already absent. The ENOENT
          // exemption is scoped to these reads only — backup/write failures
          // are recorded as errors below.
          const readConfigBytes = (): Buffer | null => {
            try {
              return readFileSync(item.path);
            } catch (err) {
              if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
              throw err;
            }
          };
          let rawBytes = readConfigBytes();
          if (!rawBytes) continue;
          let raw = rawBytes.toString("utf8");
          let res = removeColonyFromConfigContent(raw, {
            configPath: item.path,
            pluginRoot: plan.pluginRoot,
          });
          let stable = false;
          let vanished = false;
          for (let attempt = 0; attempt < 3; attempt++) {
            if (!res.changed) {
              stable = true;
              break;
            }
            const currentBytes = readConfigBytes();
            if (!currentBytes) {
              vanished = true;
              break;
            }
            if (currentBytes.equals(rawBytes)) {
              stable = true;
              break;
            }
            rawBytes = currentBytes;
            raw = currentBytes.toString("utf8");
            res = removeColonyFromConfigContent(raw, {
              configPath: item.path,
              pluginRoot: plan.pluginRoot,
            });
          }
          if (vanished) continue;
          if (!res.changed) continue;
          if (!stable) {
            errors.push(`Config ${item.path}: changed repeatedly during uninstall; left untouched`);
            continue;
          }
          // Decide whether this is a deletion or an edit. Preservation
          // backups are created only once the mutation is actually staged
          // (see below), so a fail-safe "left untouched" outcome never
          // leaves a stray backup and a slow pre-guard copy cannot hide a
          // concurrent save from the guard.
          const isDelete = item.kind === "delete-file" && res.emptyAfter;
          // Post-preview changes that emptyAfter cannot see (comments,
          // $schema, formatting, non-UTF8 bytes) still warrant a backup when
          // deleting. Unchanged files delete cleanly (no stray backup, so an
          // emptied .opencode directory can be pruned). Plans without a
          // preview fingerprint back up conservatively.
          const changedSincePreview =
            isDelete && (!item.contentHash || sha256Hex(rawBytes) !== item.contentHash);
          // Final guard immediately before mutating: read through an open
          // fd, then verify the live path still names that same file with
          // unchanged metadata. This catches an atomic save that replaces
          // the path while the final read is in flight (bytes read from the
          // old inode would otherwise match while mutation hits the new
          // file), as well as in-place changes during the read. Mutation
          // then stages the live file via a same-directory rename and
          // re-verifies the captured inode, so a save landing after this
          // guard (replacement or in-place) is captured and preserved
          // instead of being destroyed by a path-based unlink/rewrite.
          let finalFd: number;
          try {
            finalFd = openSync(item.path, "r");
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
            throw err;
          }
          let finalChanged = false;
          let finalVanished = false;
          let fdClosed = false;
          let fdStat: ReturnType<typeof fstatSync>;
          try {
            fdStat = fstatSync(finalFd);
            const chunks: Buffer[] = [];
            const buf = Buffer.alloc(64 * 1024);
            let bytesRead = 0;
            while ((bytesRead = readSync(finalFd, buf, 0, buf.length, null)) > 0) {
              chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
            }
            const finalBytes = Buffer.concat(chunks);
            let liveStat: ReturnType<typeof statSync> | null = null;
            try {
              liveStat = statSync(item.path);
            } catch (err) {
              if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
                finalVanished = true;
              } else {
                throw err;
              }
            }
            if (!finalVanished && liveStat) {
              finalChanged =
                !finalBytes.equals(rawBytes) ||
                liveStat.dev !== fdStat.dev ||
                liveStat.ino !== fdStat.ino ||
                liveStat.size !== fdStat.size ||
                liveStat.mtimeMs !== fdStat.mtimeMs ||
                liveStat.ctimeMs !== fdStat.ctimeMs;
            }
            // Close before staging renames/links below (some platforms
            // restrict renaming/deleting files open in this process); the
            // staged verification re-checks identity from saved fdStat.
            closeSync(finalFd);
            fdClosed = true;
            if (!finalVanished && !finalChanged) {
              const RETRY = { maxRetries: 3, retryDelay: 50 } as const;
              // Retain the captured inode under an exclusive backup name.
              // Hardlink preferred: writers holding the inode open keep
              // writing into the preserved file instead of an unlinked inode.
              // Falls back to a byte copy where hardlinks are unavailable.
              // Re-read the captured file when possible. Returns `fallback`
              // when it cannot be read; callers without a post-staging
              // snapshot pass null so a pre-staging snapshot is never
              // mistaken for the captured file's current content.
              const freshCapturedBytes = (stagingPath: string, fallback: Buffer | null): Buffer | null => {
                try {
                  return readFileSync(stagingPath);
                } catch {
                  return fallback;
                }
              };
              const retainCapturedAsBackup = (stagingPath: string, stagedBytes: Buffer | null): boolean => {
                for (let attempt = 0; attempt < 100; attempt++) {
                  const candidate = attempt === 0 ? `${item.path}.bak` : `${item.path}.bak.${attempt}`;
                  try {
                    linkSync(stagingPath, candidate);
                    return true;
                  } catch (err) {
                    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") continue;
                    break;
                  }
                }
                try {
                  // Re-read the captured file so a copy fallback (hardlinks
                  // unavailable) never writes bytes older than a save that
                  // landed after the caller's snapshot. If unreadable, refuse
                  // to back up: the caller must leave the staged file in
                  // place rather than unlink it.
                  const bytes = freshCapturedBytes(stagingPath, stagedBytes);
                  if (bytes === null) return false;
                  writeBackupExclusive(`${item.path}.bak`, bytes);
                  return true;
                } catch {
                  return false;
                }
              };
              // Put a captured file back WITHOUT ever overwriting a file that
              // occupies the live path: restore via hardlink (or exclusive
              // byte write where hardlinks are unavailable) only if vacant;
              // otherwise retain the captured file as an exclusive backup.
              // Returns null on success, or the error (staging file left in
              // place, preserved) on failure.
              const preserveCaptured = (stagingPath: string, stagedBytes: Buffer | null): Error | null => {
                try {
                  // Restore step is isolated from cleanup: a cleanup failure
                  // after a successful restore must not fall through to a
                  // second (redundant) restore/backup attempt.
                  let restored = false;
                  let restoredViaWrite = false;
                  try {
                    linkSync(stagingPath, item.path);
                    restored = true;
                  } catch (linkErr) {
                    const code = (linkErr as NodeJS.ErrnoException)?.code;
                    if (code !== "EEXIST") {
                      // Re-read the captured file before any byte-copy
                      // restore. If it cannot be read, NEVER write stale
                      // bytes and NEVER unlink the staged file: leave it
                      // preserved in place and report the error.
                      const bytes = freshCapturedBytes(stagingPath, stagedBytes);
                      if (bytes === null) throw linkErr;
                      try {
                        writeFileSync(item.path, bytes, { flag: "wx" });
                        restored = true;
                        restoredViaWrite = true;
                      } catch (writeErr) {
                        if ((writeErr as NodeJS.ErrnoException)?.code !== "EEXIST") throw writeErr;
                      }
                    }
                  }
                  if (restored) {
                    // Keep the captured inode alive as a backup where possible
                    // (only meaningful when restored via byte copy; the
                    // hardlink restore already shares the inode). A retention
                    // failure leaves the original at stagingPath, reported.
                    let stagingRemovable = true;
                    if (restoredViaWrite && !retainCapturedAsBackup(stagingPath, stagedBytes)) {
                      stagingRemovable = false;
                    }
                    if (stagingRemovable) {
                      try {
                        rmSync(stagingPath, { force: true, ...RETRY });
                        return null;
                      } catch (cleanupErr) {
                        return cleanupErr instanceof Error ? cleanupErr : new Error(String(cleanupErr));
                      }
                    }
                    return new Error("live config restored; backup retention failed");
                  }
                  if (!retainCapturedAsBackup(stagingPath, stagedBytes)) {
                    throw new Error("could not preserve captured file as a backup");
                  }
                  rmSync(stagingPath, { force: true, ...RETRY });
                  return null;
                } catch (err) {
                  return err instanceof Error ? err : new Error(String(err));
                }
              };
              const reportChanged = (stagingPath: string, recoveryError: Error | null) => {
                if (recoveryError) {
                  errors.push(
                    `Config ${item.path}: changed during uninstall; captured file preserved at ${stagingPath} (${recoveryError.message})`,
                  );
                } else {
                  errors.push(`Config ${item.path}: changed during uninstall; left untouched`);
                }
              };
              const stageLivePath = (): string | null => {
                const stagingPath = `${item.path}.uninstall-staging-${randomBytes(8).toString("hex")}`;
                try {
                  renameSync(item.path, stagingPath);
                  return stagingPath;
                } catch (err) {
                  if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
                    finalVanished = true;
                    return null;
                  }
                  throw err;
                }
              };
              // Callers MUST read the bytes BEFORE calling this so the stat is
              // taken after the read: an in-place write completing during the
              // read then changes mtime/size (or bytes) and is detected. No
              // ctime comparison — the staging rename itself updates ctime.
              const stagedMatchesFd = (stagingPath: string, stagedBytes: Buffer): boolean => {
                const stagedStat = statSync(stagingPath);
                return (
                  stagedStat.dev === fdStat.dev &&
                  stagedStat.ino === fdStat.ino &&
                  stagedStat.size === fdStat.size &&
                  stagedStat.mtimeMs === fdStat.mtimeMs &&
                  stagedBytes.equals(rawBytes)
                );
              };
              const pruneEmptiedOpencodeDir = () => {
                const parentDir = dirname(item.path);
                if (basename(parentDir) === ".opencode") {
                  try {
                    // Non-recursive: fails if a file appeared after our
                    // checks, instead of recursively deleting it.
                    rmdirSync(parentDir);
                    removed.push(parentDir);
                  } catch {
                    // Ignore non-empty dir
                  }
                }
              };
              if (isDelete) {
                let stagingPath: string | null = null;
                try {
                  stagingPath = stageLivePath();
                  if (stagingPath) {
                    // Read BEFORE stat (see stagedMatchesFd).
                    const stagedBytes = readFileSync(stagingPath);
                    if (!stagedMatchesFd(stagingPath, stagedBytes)) {
                      const recoveryError = preserveCaptured(stagingPath, stagedBytes);
                      reportChanged(stagingPath, recoveryError);
                    } else {
                      // Re-verify immediately before discarding: a writer
                      // holding the captured inode open may have finished a
                      // save after the first verification.
                      const restagedBytes = readFileSync(stagingPath);
                      if (!stagedMatchesFd(stagingPath, restagedBytes)) {
                        const recoveryError = preserveCaptured(stagingPath, restagedBytes);
                        reportChanged(stagingPath, recoveryError);
                      } else {
                        // Retain captured bytes via hardlink backup for
                        // post-preview changes so writers holding the captured
                        // inode open keep writing into the preserved backup
                        // and cannot lose saves to nlink == 0.
                        const retainedBackup = changedSincePreview
                          ? retainCapturedAsBackup(stagingPath, restagedBytes)
                          : null;
                        if (retainedBackup === false) {
                          const recoveryError = preserveCaptured(stagingPath, restagedBytes);
                          reportChanged(stagingPath, recoveryError);
                        } else {
                          // Before discarding, re-check the live path: a
                          // concurrent process may have recreated a file
                          // there while the original was staged. Leave it
                          // untouched and report the interference instead of
                          // claiming the path was removed.
                          if (existsSync(item.path)) {
                            if (retainedBackup === null) {
                              if (retainCapturedAsBackup(stagingPath, restagedBytes)) {
                                rmSync(stagingPath, { force: true, ...RETRY });
                                errors.push(
                                  `Config ${item.path}: changed during uninstall; concurrent file at live path left untouched`,
                                );
                              } else {
                                errors.push(
                                  `Config ${item.path}: changed during uninstall; live path reoccupied; captured file preserved at ${stagingPath}`,
                                );
                              }
                            } else {
                              rmSync(stagingPath, { force: true, ...RETRY });
                              errors.push(
                                `Config ${item.path}: changed during uninstall; concurrent file at live path left untouched`,
                              );
                            }
                          } else {
                            // Unchanged colony-only project configs delete
                            // cleanly with no stray backup so an emptied
                            // .opencode dir can be pruned. Documented POSIX
                            // limitation: a process that still holds this
                            // inode open via fd and writes AFTER unlink
                            // writes to an unlinked inode; preserving that
                            // would require always leaving a hardlink backup
                            // behind (rejected: stray backups for every clean
                            // delete would also block .opencode cleanup).
                            // Edits and post-preview changes DO keep a
                            // hardlink backup.
                            rmSync(stagingPath, { force: true, ...RETRY });
                            removed.push(item.path);
                            pruneEmptiedOpencodeDir();
                          }
                        }
                      }
                    }
                  }
                } catch (err) {
                  // Restore the captured file if the live path is vacant;
                  // otherwise report where the captured file was preserved.
                  let note = "";
                  try {
                    if (stagingPath && existsSync(stagingPath)) {
                      if (!existsSync(item.path)) {
                        // Pass null (no post-staging snapshot): preserveCaptured
                        // first tries a hardlink restore (works even when the
                        // staging file is unreadable), and byte-copies only
                        // after a fresh read — never stale pre-staging bytes.
                        const recoveryError = preserveCaptured(stagingPath, null);
                        note = recoveryError
                          ? `; captured file preserved at ${stagingPath} (${recoveryError.message})`
                          : "";
                      } else {
                        note = `; captured file preserved at ${stagingPath}`;
                      }
                    }
                  } catch {
                    if (stagingPath) note = `; captured file preserved at ${stagingPath}`;
                  }
                  errors.push(`Config ${item.path}: ${err instanceof Error ? err.message : String(err)}${note}`);
                }
              } else {
                // Staged edit: capture the live file by rename and verify it
                // is still the file the decision was computed from. Publish
                // by exclusively creating the live path from a prepared temp
                // file, so neither a replacement nor an in-place save at the
                // live path can be overwritten. The captured inode is retained
                // under an exclusive backup name (exactly one backup — no
                // duplicate .bak/.bak.1) so writers holding it open keep
                // writing to preserved content.
                const stagingPath = stageLivePath();
                if (stagingPath) {
                  let tmpPath: string | null = null;
                  try {
                    const stagedBytes = readFileSync(stagingPath);
                    if (!stagedMatchesFd(stagingPath, stagedBytes)) {
                      const recoveryError = preserveCaptured(stagingPath, stagedBytes);
                      reportChanged(stagingPath, recoveryError);
                    } else {
                      const nextBytes = Buffer.from(res.nextContent, "utf8");
                      tmpPath = `${item.path}.uninstall-edit-${randomBytes(8).toString("hex")}`;
                      writeFileSync(tmpPath, nextBytes, { flag: "wx" });
                      // Publish only if the live path is vacant. Hardlink is
                      // atomic/exclusive; on filesystems without hardlinks fall
                      // back to an exclusive-create byte write (still never
                      // overwrites a concurrent file).
                      let published = false;
                      try {
                        linkSync(tmpPath, item.path);
                        published = true;
                      } catch (err) {
                        const code = (err as NodeJS.ErrnoException)?.code;
                        if (code !== "EEXIST") {
                          try {
                            writeFileSync(item.path, nextBytes, { flag: "wx" });
                            published = true;
                          } catch (wxErr) {
                            if ((wxErr as NodeJS.ErrnoException)?.code !== "EEXIST") throw wxErr;
                          }
                        }
                      }
                      if (!published) {
                        // A concurrent file now lives at the live path:
                        // preserve the captured original and the edited bytes
                        // as backups, leave the live file untouched, report.
                        const retained = retainCapturedAsBackup(stagingPath, stagedBytes);
                        let editedPreserved = true;
                        try {
                          writeBackupExclusive(`${item.path}.bak`, nextBytes);
                        } catch {
                          editedPreserved = false;
                        }
                        let cleanupError: Error | null = null;
                        if (retained) {
                          try {
                            rmSync(stagingPath, { force: true, ...RETRY });
                          } catch (err) {
                            cleanupError = err instanceof Error ? err : new Error(String(err));
                          }
                        }
                        let tmpCleanupError: Error | null = null;
                        if (editedPreserved) {
                          try {
                            rmSync(tmpPath, { force: true, ...RETRY });
                            tmpPath = null;
                          } catch (err) {
                            // Keep tmpPath on disk and report it below.
                            tmpCleanupError = err instanceof Error ? err : new Error(String(err));
                          }
                        }
                        if (retained && editedPreserved && !cleanupError && !tmpCleanupError) {
                          reportChanged(stagingPath, null);
                        } else {
                          const notes: string[] = [];
                          if (!retained) notes.push(`captured original preserved at ${stagingPath}`);
                          else if (cleanupError) {
                            notes.push(
                              `captured original preserved as backup; staging cleanup failed (${cleanupError.message}) at ${stagingPath}`,
                            );
                          }
                          if (!editedPreserved) notes.push(`edited bytes preserved at ${tmpPath}`);
                          else if (tmpCleanupError) {
                            notes.push(
                              `edited bytes preserved as backup; temp cleanup failed (${tmpCleanupError.message}) at ${tmpPath}`,
                            );
                          }
                          errors.push(
                            `Config ${item.path}: changed during uninstall; left untouched (${notes.join("; ")})`,
                          );
                        }
                      } else {
                        // Published: live path now carries the edited bytes.
                        // Record the edit first so cleanup failures cannot
                        // hide accounting, then retain the captured inode.
                        edited.push(item.path);
                        if (tmpPath) {
                          try {
                            rmSync(tmpPath, { force: true, ...RETRY });
                            tmpPath = null;
                          } catch {
                            // Best-effort temp cleanup; tmp duplicates
                            // published content and is not user data.
                          }
                        }
                        if (retainCapturedAsBackup(stagingPath, stagedBytes)) {
                          try {
                            rmSync(stagingPath, { force: true, ...RETRY });
                          } catch (err) {
                            errors.push(
                              `Config ${item.path}: edited content published; captured original preserved at ${stagingPath} (${err instanceof Error ? err.message : String(err)})`,
                            );
                          }
                        } else {
                          errors.push(
                            `Config ${item.path}: edited content published; captured original preserved at ${stagingPath}`,
                          );
                        }
                      }
                    }
                  } catch (err) {
                    // Unexpected failure after the live file was captured by
                    // rename: restore it if the live path is vacant, clean the
                    // temp file, and report where the captured file is.
                    let note = "";
                    try {
                      if (!existsSync(item.path) && existsSync(stagingPath)) {
                        // Pass null (no post-staging snapshot): preserveCaptured
                        // first tries a hardlink restore (works even when the
                        // staging file is unreadable), and byte-copies only
                        // after a fresh read — never stale pre-staging bytes.
                        const recoveryError = preserveCaptured(stagingPath, null);
                        note = recoveryError
                          ? `; captured file preserved at ${stagingPath} (${recoveryError.message})`
                          : "";
                      } else if (existsSync(stagingPath)) {
                        note = `; captured file preserved at ${stagingPath}`;
                      }
                    } catch {
                      note = `; captured file preserved at ${stagingPath}`;
                    }
                    if (tmpPath) {
                      try {
                        rmSync(tmpPath, { force: true, ...RETRY });
                      } catch {
                        note += `; temp file preserved at ${tmpPath}`;
                      }
                    }
                    errors.push(
                      `Config ${item.path}: ${err instanceof Error ? err.message : String(err)}${note}`,
                    );
                  }
                }
              }
            }
          } finally {
            if (!fdClosed) closeSync(finalFd);
          }
          if (finalVanished) continue;
          if (finalChanged) {
            errors.push(`Config ${item.path}: changed during uninstall; left untouched`);
            continue;
          }
        } catch (err) {
          errors.push(`Config ${item.path}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  // 3. Runtime data (~/.opencode-colony)
  const runtimeCat = categoryMap.get("runtimeData");
  if (runtimeCat) {
    if (!selection.runtimeData) {
      for (const item of runtimeCat.items) skipped.push(item.path);
    } else if (runtimeCat.items.length > 0) {
      try {
        await hooks?.beforeRuntimeDataDelete?.();
      } catch (err) {
        errors.push(`Shutdown hook error: ${err instanceof Error ? err.message : String(err)}`);
      }
      const repoRootsToPrune = new Set<string>();
      for (const item of runtimeCat.items) {
        if (!existsSync(item.path)) continue;
        for (const repoRoot of collectRecordedRepoRoots(item.path, plan.workspaceRoot)) {
          repoRootsToPrune.add(repoRoot);
        }
      }
      for (const item of runtimeCat.items) {
        if (!existsSync(item.path)) continue;
        try {
          rmSync(item.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
          removed.push(item.path);
        } catch (err) {
          errors.push(`Runtime data ${item.path}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      for (const repoRoot of repoRootsToPrune) {
        if (existsSync(join(repoRoot, ".git"))) {
          runGit(repoRoot, ["worktree", "prune"]);
        }
      }
    }
  }

  // 4. Build artifacts (node_modules, dist)
  const buildCat = categoryMap.get("buildArtifacts");
  if (buildCat) {
    if (!selection.buildArtifacts) {
      for (const item of buildCat.items) skipped.push(item.path);
    } else {
      for (const item of buildCat.items) {
        if (!existsSync(item.path)) continue;
        try {
          rmSync(item.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
          removed.push(item.path);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`Build artifact ${item.path}: ${msg}`);
          nextSteps.push(formatLockedFolderHint(item.path));
        }
      }
    }
  }

  // 5. Temporary files
  const tempCat = categoryMap.get("tempFiles");
  if (tempCat) {
    if (!selection.tempFiles) {
      for (const item of tempCat.items) skipped.push(item.path);
    } else {
      for (const item of tempCat.items) {
        if (!existsSync(item.path)) continue;
        try {
          rmSync(item.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
          removed.push(item.path);
        } catch (err) {
          errors.push(`Temp ${item.path}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  // Optional complete source removal (CLI opt-in only)
  if (selectionInput?.removeSource && existsSync(plan.pluginRoot)) {
    try {
      rmSync(plan.pluginRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      removed.push(plan.pluginRoot);
    } catch (err) {
      errors.push(`Source dir ${plan.pluginRoot}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (selection.pluginRegistration) {
    nextSteps.push(...plan.reloadCommands.map((cmd) => `Run: ${cmd}`));
  }

  const verification = await verifyUninstall(plan, selection, hooks?.env);
  const allVerified = verification.every((v) => v.passed);

  return {
    ok: errors.length === 0 && allVerified,
    removed,
    edited,
    skipped,
    errors,
    verification,
    nextSteps,
  };
}
