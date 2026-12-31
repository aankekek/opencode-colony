import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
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

export function backupConfigIfCommented(configPath: string, raw: string): string | null {
  if (!configPath.toLowerCase().endsWith(".jsonc") && !hasJsonComments(raw)) {
    return null;
  }
  const backupPath = `${configPath}.bak`;
  writeFileSync(backupPath, raw, "utf8");
  return backupPath;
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
      const raw = readFileSync(cfgPath, "utf8");
      const res = removeColonyFromConfigContent(raw, { configPath: cfgPath, pluginRoot });
      if (res.changed) {
        regItems.push({
          path: cfgPath,
          kind: res.emptyAfter ? "delete-file" : "edit-config",
          detail: res.emptyAfter
            ? "Delete project colony config (and remove empty .opencode/ directory)"
            : "Remove opencode-colony entry from project config",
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
          if (item.kind === "delete-file") {
            rmSync(item.path, { force: true });
            removed.push(item.path);
            const parentDir = dirname(item.path);
            if (basename(parentDir) === ".opencode") {
              try {
                if (readdirSync(parentDir).length === 0) {
                  rmSync(parentDir, { recursive: true, force: true });
                  removed.push(parentDir);
                }
              } catch {
                // Ignore non-empty dir
              }
            }
          } else {
            const raw = readFileSync(item.path, "utf8");
            const res = removeColonyFromConfigContent(raw, {
              configPath: item.path,
              pluginRoot: plan.pluginRoot,
            });
            if (res.changed) {
              backupConfigIfCommented(item.path, raw);
              writeFileSync(item.path, res.nextContent, "utf8");
              edited.push(item.path);
            }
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
