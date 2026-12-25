import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDismissGuard } from "../gui/state.js";

const testDir = dirname(fileURLToPath(import.meta.url));
const guiDir = join(testDir, "..", "gui");

describe("createDismissGuard", () => {
  test("starts false, becomes true after dismiss(), resets to false, and is safe to call repeatedly", () => {
    const guard = createDismissGuard();

    expect(guard.isDismissed()).toBe(false);
    expect(guard.isDismissed()).toBe(false);

    guard.dismiss();
    expect(guard.isDismissed()).toBe(true);
    guard.dismiss();
    expect(guard.isDismissed()).toBe(true);

    guard.reset();
    expect(guard.isDismissed()).toBe(false);
    guard.reset();
    expect(guard.isDismissed()).toBe(false);
  });
});

describe("dialog post-await dismissal guards", () => {
  const modules = ["control_dialog.js", "onboarding_dialog.js", "uninstall_dialog.js"];
  const requirePattern =
    /const\s*\{[^}]*\bcreateDismissGuard\b[^}]*\}\s*=\s*require\s*\(\s*["']\.\/state\.js["']\s*\)/;
  const createPattern = /const\s+([A-Za-z_$][\w$]*)\s*=\s*createDismissGuard\s*\(\s*\)/;

  for (const mod of modules) {
    test(`${mod} creates a dismiss guard, checks isDismissed() after await, and calls dismiss() in onDismiss`, () => {
      const source = readFileSync(join(guiDir, mod), "utf8");

      expect(source).toMatch(requirePattern);
      const created = source.match(createPattern);
      expect(created).not.toBeNull();

      const guardName = created![1];
      const postAwaitGuard = new RegExp(
        `await[\\s\\S]{0,600}?if\\s*\\(\\s*${guardName}\\.isDismissed\\(\\)\\s*\\)\\s*return`
      );
      expect(source).toMatch(postAwaitGuard);

      const onDismissCall = new RegExp(
        `onDismiss\\s*\\(\\s*\\)\\s*\\{[\\s\\S]{0,200}?${guardName}\\.dismiss\\(\\)`
      );
      expect(source).toMatch(onDismissCall);
    });
  }
});
