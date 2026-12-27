import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { backupConfigIfCommented, stripJsonComments } from "../src/bridge/uninstall.js";

const COLONY_MATCH_RE = /(?:^|[\\/])opencode-colony(?:$|[\\/])|local\.opencode-colony/i;

/**
 * Options a newly registered plugin entry gets. Fresh workspaces default to
 * Turbo shell policy (`autoAllowShell: true`) in the runtime; keep this entry
 * minimal and preserve existing user options on re-registration.
 */
const DEFAULT_PLUGIN_OPTIONS = { boardServer: true } as const;

export interface GuiManifestValidationResult {
  ok: boolean;
  error?: string;
  manifestPath: string;
  entryPath?: string;
}

/**
 * Validates that `package.json` exports `./gui-experimental` pointing to a
 * `plugin.toml` inside `pluginRoot`, that the manifest exists on disk, and that
 * its declared `entry` (defaulting to `init.js`) exists inside the manifest
 * directory without path traversal.
 */
export function validateGuiManifest(pluginRoot: string): GuiManifestValidationResult {
  const resolvedRoot = resolve(pluginRoot);
  const defaultManifestPath = join(resolvedRoot, "gui", "plugin.toml");
  const pkgPath = join(resolvedRoot, "package.json");

  if (!existsSync(pkgPath)) {
    return {
      ok: false,
      error: `Missing package.json at ${pkgPath}`,
      manifestPath: defaultManifestPath,
    };
  }

  let pkg: unknown;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as unknown;
  } catch (err) {
    return {
      ok: false,
      error: `Failed to parse package.json: ${err instanceof Error ? err.message : String(err)}`,
      manifestPath: defaultManifestPath,
    };
  }

  const exportsField =
    pkg && typeof pkg === "object" && !Array.isArray(pkg)
      ? (pkg as { exports?: unknown }).exports
      : undefined;
  const guiExport =
    exportsField && typeof exportsField === "object" && !Array.isArray(exportsField)
      ? (exportsField as Record<string, unknown>)["./gui-experimental"]
      : undefined;

  if (typeof guiExport !== "string" || !guiExport.trim()) {
    return {
      ok: false,
      error: 'package.json exports["./gui-experimental"] must point to "./gui/plugin.toml"',
      manifestPath: defaultManifestPath,
    };
  }

  const manifestPath = resolve(resolvedRoot, guiExport);
  const relManifest = relative(resolvedRoot, manifestPath);
  if (
    relManifest === "" ||
    relManifest.startsWith("..") ||
    isAbsolute(relManifest) ||
    basename(manifestPath) !== "plugin.toml"
  ) {
    return {
      ok: false,
      error: `package.json exports["./gui-experimental"] (${guiExport}) must point to a plugin.toml file inside ${resolvedRoot}`,
      manifestPath: defaultManifestPath,
    };
  }

  if (!existsSync(manifestPath)) {
    return {
      ok: false,
      error: `Missing Psychoscript GUI manifest at ${manifestPath}`,
      manifestPath,
    };
  }

  let manifestText: string;
  try {
    manifestText = readFileSync(manifestPath, "utf8");
  } catch (err) {
    return {
      ok: false,
      error: `Failed to read ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`,
      manifestPath,
    };
  }

  const entryMatch = /^\s*entry\s*=\s*["']([^"']+)["']\s*(?:#.*)?$/m.exec(manifestText);
  const entry = entryMatch ? entryMatch[1] : "init.js";
  const manifestDir = dirname(manifestPath);
  const entryPath = resolve(manifestDir, entry);
  const relEntry = relative(manifestDir, entryPath);

  if (relEntry === "" || relEntry.startsWith("..") || isAbsolute(relEntry)) {
    return {
      ok: false,
      error: `GUI manifest entry "${entry}" must resolve inside ${manifestDir}`,
      manifestPath,
      entryPath,
    };
  }

  if (!existsSync(entryPath)) {
    return {
      ok: false,
      error: `Missing Psychoscript GUI entry file at ${entryPath} (referenced by ${manifestPath})`,
      manifestPath,
      entryPath,
    };
  }

  return { ok: true, manifestPath, entryPath };
}

function samePath(a: string, b: string): boolean {
  const ra = resolve(a);
  const rb = resolve(b);
  return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

export function registerColonyInGlobalConfig(
  configPath: string,
  pluginRoot: string,
): { changed: boolean; created: boolean } {
  let created = false;
  let existingRaw: string | null = null;
  let parsed: Record<string, unknown> = { $schema: "https://opencode.ai/config.json", plugins: [] };

  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, "utf8");
    existingRaw = raw;
    const obj = JSON.parse(stripJsonComments(raw)) as unknown;
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      parsed = obj as Record<string, unknown>;
    }
  } else {
    created = true;
    mkdirSync(dirname(configPath), { recursive: true });
  }

  const targetPath = resolve(pluginRoot);
  const plugins = Array.isArray(parsed.plugins) ? [...parsed.plugins] : [];
  const matchingIndices: number[] = [];
  for (let i = 0; i < plugins.length; i++) {
    const entry = plugins[i];
    if (typeof entry === "string") {
      if (COLONY_MATCH_RE.test(entry)) matchingIndices.push(i);
    } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const pkg = (entry as { package?: unknown; id?: unknown }).package ?? (entry as { id?: unknown }).id;
      if (typeof pkg === "string" && COLONY_MATCH_RE.test(pkg)) matchingIndices.push(i);
    }
  }

  if (matchingIndices.length === 1) {
    const existing = plugins[matchingIndices[0]];
    if (existing && typeof existing === "object" && !Array.isArray(existing)) {
      const pkg = (existing as { package?: unknown }).package;
      if (typeof pkg === "string" && samePath(pkg, targetPath)) {
        return { changed: false, created: false };
      }
    }
  }

  if (matchingIndices.length > 0) {
    const first = plugins[matchingIndices[0]];
    const firstObj = first && typeof first === "object" && !Array.isArray(first)
      ? (first as { options?: unknown })
      : null;
    const preservedOptions = firstObj && firstObj.options !== undefined
      ? firstObj.options
      : { ...DEFAULT_PLUGIN_OPTIONS };
    const replacement = {
      package: targetPath,
      options: preservedOptions,
    };
    const nextPlugins: unknown[] = [];
    let replaced = false;
    for (let i = 0; i < plugins.length; i++) {
      if (matchingIndices.includes(i)) {
        if (!replaced) {
          nextPlugins.push(replacement);
          replaced = true;
        }
      } else {
        nextPlugins.push(plugins[i]);
      }
    }
    parsed.plugins = nextPlugins;
  } else {
    plugins.push({
      package: targetPath,
      options: { ...DEFAULT_PLUGIN_OPTIONS },
    });
    parsed.plugins = plugins;
  }

  if (existingRaw !== null) {
    backupConfigIfCommented(configPath, existingRaw);
  }
  writeFileSync(configPath, JSON.stringify(parsed, null, 2) + "\n", "utf8");
  return { changed: true, created };
}

function main() {
  const args = new Set(process.argv.slice(2));
  const forceRebuild = args.has("--rebuild");
  const pluginRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const globalConfigPath = join(homedir(), ".config", "opencode", "opencode.json");

  if (!existsSync(join(pluginRoot, "node_modules"))) {
    console.log("[install:plugin] Installing dependencies (bun install)...");
    execFileSync(process.execPath, ["install"], { cwd: pluginRoot, stdio: "inherit" });
  }

  const manifest = validateGuiManifest(pluginRoot);
  if (!manifest.ok) {
    console.error(`[install:plugin] ERROR: ${manifest.error}`);
    process.exit(1);
  }

  if (forceRebuild) {
    console.log("[install:plugin] Verifying plugin and Psychoscript GUI types (bun run typecheck)...");
    execFileSync(process.execPath, ["run", "typecheck"], { cwd: pluginRoot, stdio: "inherit" });
  }

  const reg = registerColonyInGlobalConfig(globalConfigPath, pluginRoot);
  if (reg.changed) {
    console.log(`[install:plugin] ${reg.created ? "Created" : "Updated"} ${globalConfigPath} with opencode-colony.`);
  } else {
    console.log(`[install:plugin] opencode-colony is already registered in ${globalConfigPath}.`);
  }

  console.log("\nDone! Fully quit and restart OpenCode Desktop to load the Colony Board Psychoscript GUI, pills, and settings (approve server-rpc & embeds capabilities in Settings -> Extensions -> Plugins if prompted).");
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main();
}
