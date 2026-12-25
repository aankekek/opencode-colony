import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { registerColonyInGlobalConfig, validateGuiManifest } from "../scripts/install.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "colony-install-manifest-"));
  return {
    root,
    write: (rel: string, contents: string) => {
      const full = join(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, contents, "utf8");
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe("validateGuiManifest", () => {
  test("returns ok when package.json, gui/plugin.toml, and gui/init.js are valid", () => {
    const f = fixture();
    try {
      f.write("package.json", JSON.stringify({ exports: { "./gui-experimental": "./gui/plugin.toml" } }));
      f.write("gui/plugin.toml", 'id = "opencode-colony"\nentry = "init.js"\n');
      f.write("gui/init.js", "export default {};\n");

      const res = validateGuiManifest(f.root);
      expect(res.ok).toBe(true);
      expect(res.manifestPath).toBe(join(f.root, "gui", "plugin.toml"));
      expect(res.entryPath).toBe(join(f.root, "gui", "init.js"));
    } finally {
      f.cleanup();
    }
  });

  test("fails when gui/plugin.toml is missing", () => {
    const f = fixture();
    try {
      f.write("package.json", JSON.stringify({ exports: { "./gui-experimental": "./gui/plugin.toml" } }));

      const res = validateGuiManifest(f.root);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("plugin.toml");
    } finally {
      f.cleanup();
    }
  });

  test("fails when the entry file referenced by plugin.toml is missing", () => {
    const f = fixture();
    try {
      f.write("package.json", JSON.stringify({ exports: { "./gui-experimental": "./gui/plugin.toml" } }));
      f.write("gui/plugin.toml", 'id = "opencode-colony"\nentry = "init.js"\n');

      const res = validateGuiManifest(f.root);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("init.js");
    } finally {
      f.cleanup();
    }
  });

  test("fails when ./gui-experimental export points to a .cjs bundle", () => {
    const f = fixture();
    try {
      f.write("package.json", JSON.stringify({ exports: { "./gui-experimental": "./dist/gui-experimental.cjs" } }));
      f.write("dist/gui-experimental.cjs", "// legacy bundle\n");

      const res = validateGuiManifest(f.root);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("plugin.toml");
    } finally {
      f.cleanup();
    }
  });

  test("fails when plugin.toml entry attempts path traversal", () => {
    const f = fixture();
    try {
      f.write("package.json", JSON.stringify({ exports: { "./gui-experimental": "./gui/plugin.toml" } }));
      f.write("gui/plugin.toml", 'id = "opencode-colony"\nentry = "../index.ts"\n');
      f.write("index.ts", "export {};\n");

      const res = validateGuiManifest(f.root);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("../index.ts");
    } finally {
      f.cleanup();
    }
  });
});

describe("registerColonyInGlobalConfig defaults", () => {
  test("a new registration does not pre-enable shell widening", () => {
    const root = mkdtempSync(join(tmpdir(), "colony-install-options-"));
    try {
      const cfgPath = join(root, ".config", "opencode", "opencode.json");
      mkdirSync(dirname(cfgPath), { recursive: true });
      writeFileSync(cfgPath, JSON.stringify({ plugins: [] }, null, 2), "utf8");

      const pluginRoot = join(root, "tools", "opencode-colony");
      expect(registerColonyInGlobalConfig(cfgPath, pluginRoot).changed).toBe(true);

      const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as {
        plugins: Array<{ package: string; options?: Record<string, unknown> }>;
      };
      expect(parsed.plugins).toHaveLength(1);
      expect(parsed.plugins[0].options).toEqual({ boardServer: true });
      expect(parsed.plugins[0].options).not.toHaveProperty("overrideShellAllow");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("existing options are preserved when updating a stale path", () => {
    const root = mkdtempSync(join(tmpdir(), "colony-install-preserve-"));
    try {
      const cfgPath = join(root, ".config", "opencode", "opencode.json");
      mkdirSync(dirname(cfgPath), { recursive: true });
      writeFileSync(
        cfgPath,
        JSON.stringify(
          {
            plugins: [
              { package: join(root, "old-dir", "opencode-colony"), options: { overrideShellAllow: true, workerShellPolicy: "allow" } },
            ],
          },
          null,
          2,
        ),
        "utf8",
      );

      registerColonyInGlobalConfig(cfgPath, join(root, "tools", "opencode-colony"));

      const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as {
        plugins: Array<{ package: string; options?: Record<string, unknown> }>;
      };
      expect(parsed.plugins[0].options).toEqual({ overrideShellAllow: true, workerShellPolicy: "allow" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
