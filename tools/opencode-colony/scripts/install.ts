import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripJsonComments } from "../src/uninstall.js";

const COLONY_MATCH_RE = /(?:^|[\\/])opencode-colony(?:$|[\\/])|local\.opencode-colony/i;

/**
 * Options a newly registered plugin entry gets. Shell widening is opt-in
 * (`overrideShellAllow` defaults to false), so do not pre-enable it here.
 */
const DEFAULT_PLUGIN_OPTIONS = { boardServer: true } as const;

/**
 * True when `dist/gui-experimental.cjs` is missing or older than any file that
 * feeds it. The installer used to rebuild only when the bundle was absent, so a
 * checkout with a committed-but-stale bundle never picked up GUI fixes.
 */
export function guiBundleIsStale(pluginRoot: string): boolean {
  const bundlePath = join(pluginRoot, "dist", "gui-experimental.cjs");
  let bundleMtime: number;
  try {
    bundleMtime = statSync(bundlePath).mtimeMs;
  } catch {
    return true;
  }

  const newestMtime = (path: string): number => {
    let stat;
    try {
      stat = statSync(path);
    } catch {
      return 0;
    }
    if (!stat.isDirectory()) return stat.mtimeMs;
    let entries: string[];
    try {
      entries = readdirSync(path);
    } catch {
      return 0;
    }
    let newest = 0;
    for (const entry of entries) {
      newest = Math.max(newest, newestMtime(join(path, entry)));
    }
    return newest;
  };

  return ["src", "index.ts", "vite.config.ts", "package.json"].some(
    (rel) => newestMtime(join(pluginRoot, rel)) > bundleMtime,
  );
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
  let parsed: Record<string, unknown> = { $schema: "https://opencode.ai/config.json", plugins: [] };

  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, "utf8");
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
    execFileSync("bun", ["install"], { cwd: pluginRoot, stdio: "inherit" });
  }

  if (forceRebuild || guiBundleIsStale(pluginRoot)) {
    console.log("[install:plugin] Building Desktop GUI bundle (bun run build:gui)...");
    execFileSync("bun", ["run", "build:gui"], { cwd: pluginRoot, stdio: "inherit" });
  }

  const reg = registerColonyInGlobalConfig(globalConfigPath, pluginRoot);
  if (reg.changed) {
    console.log(`[install:plugin] ${reg.created ? "Created" : "Updated"} ${globalConfigPath} with opencode-colony.`);
  } else {
    console.log(`[install:plugin] opencode-colony is already registered in ${globalConfigPath}.`);
  }

  console.log("\nDone! Fully quit and restart OpenCode Desktop to load the Colony Board GUI, pills, and settings.");
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main();
}
