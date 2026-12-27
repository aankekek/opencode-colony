import { describe, expect, test } from "bun:test";
import {
  RECOMMENDED_ROLE_TARGETS as TS_TARGETS,
  ROLE_ORDER as TS_ROLE_ORDER,
  resolveRecommendedRoleModels as resolveTs,
  type RecommendedModelCatalogItem,
} from "../src/core/recommended-models.js";
import {
  RECOMMENDED_ROLE_TARGETS as GUI_TARGETS,
  ROLE_ORDER as GUI_ROLE_ORDER,
  resolveRecommendedRoleModels as resolveGui,
} from "../gui/recommended_models.js";

type GuiCatalogItem = {
  providerID: string;
  id: string;
  name?: string;
  variants?: string[];
};

function serializeTargets(targets: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const role of Object.keys(targets).sort()) {
    const target = targets[role];
    out[role] = {
      role: target.role,
      title: target.title,
      subtitle: target.subtitle,
      displayLabel: target.displayLabel,
      patterns: (target.patterns as RegExp[]).map((pattern) => ({
        source: pattern.source,
        flags: pattern.flags,
      })),
      tierPatterns: (target.tierPatterns as RegExp[]).map((pattern) => ({
        source: pattern.source,
        flags: pattern.flags,
      })),
      preferredProviders: [...target.preferredProviders],
      preferredVariant: target.preferredVariant ?? null,
      fallbackSpec: target.fallbackSpec,
    };
  }
  return out;
}

function expectSameResolverOutput(
  catalog: GuiCatalogItem[],
  fallback?: Partial<Record<"coordinator" | "worker" | "verifier" | "monitor", string>>,
) {
  const guiResult = resolveGui(catalog as any, fallback);
  const tsResult = resolveTs(catalog as RecommendedModelCatalogItem[], fallback);
  expect(tsResult).toEqual(guiResult);
  return tsResult;
}

describe("recommended-models lockstep (src/core vs gui)", () => {
  test("ROLE_ORDER and RECOMMENDED_ROLE_TARGETS deep-equal (RegExp source/flags)", () => {
    expect([...TS_ROLE_ORDER]).toEqual([...GUI_ROLE_ORDER]);
    expect(serializeTargets(TS_TARGETS)).toEqual(serializeTargets(GUI_TARGETS as any));
  });

  test("exact-id match beats earlier *-fast/*-free variants sharing the display name", () => {
    const catalog: GuiCatalogItem[] = [
      { providerID: "opencode-go", id: "deepseek-v4.1-flash-fast", name: "DeepSeek V4.1 Flash", variants: ["high", "max"] },
      { providerID: "opencode-go", id: "deepseek-v4.1-flash-free", name: "DeepSeek V4.1 Flash", variants: ["high", "max"] },
      { providerID: "opencode-go", id: "deepseek-v4.1-flash", variants: ["low", "high", "max"] },
      { providerID: "opencode-go", id: "muse-ember-1.1", variants: ["high", "max"] },
      { providerID: "opencode-go", id: "iceman-contributor-free" },
    ];

    expect(expectSameResolverOutput(catalog)).toEqual({
      coordinator: "opencode-go/deepseek-v4.1-flash#high",
      worker: "opencode-go/muse-ember-1.1#max",
      verifier: "opencode-go/deepseek-v4.1-flash#max",
      monitor: "opencode-go/iceman-contributor-free",
    });
  });

  test("preferred variant present (case-insensitive, catalog casing kept) and absent (bare base)", () => {
    const catalog: GuiCatalogItem[] = [
      { providerID: "opencode-go", id: "deepseek-v4.1-flash", variants: ["low", "High", "MAX"] },
      { providerID: "opencode-go", id: "muse-ember-1.1", variants: ["high"] },
      { providerID: "opencode-go", id: "iceman-contributor-free", variants: ["fast"] },
    ];

    expect(expectSameResolverOutput(catalog)).toEqual({
      coordinator: "opencode-go/deepseek-v4.1-flash#High",
      worker: "opencode-go/muse-ember-1.1",
      verifier: "opencode-go/deepseek-v4.1-flash#MAX",
      monitor: "opencode-go/iceman-contributor-free",
    });
  });

  test("non-empty catalog with no pattern match never emits out-of-catalog fallbackSpec", () => {
    const catalog: GuiCatalogItem[] = [
      { providerID: "zeta", id: "z-model", variants: ["low"] },
      { providerID: "zeta", id: "alt-model", variants: ["high"] },
    ];

    expect(expectSameResolverOutput(catalog)).toEqual({
      coordinator: "zeta/z-model",
      worker: "zeta/z-model",
      verifier: "zeta/z-model",
      monitor: "zeta/z-model",
    });

    // Valid in-catalog explicit fallback wins per role; out-of-catalog fallback is ignored.
    expect(
      expectSameResolverOutput(catalog, {
        worker: "zeta/alt-model#high",
        monitor: "opencode-go/iceman-contributor-free",
      }),
    ).toEqual({
      coordinator: "zeta/z-model",
      worker: "zeta/alt-model#high",
      verifier: "zeta/z-model",
      monitor: "zeta/z-model",
    });
  });

  test("provider-agnostic tier patterns resolve role-appropriate models when opencode-go is absent", () => {
    const anthropicCatalog: GuiCatalogItem[] = [
      { providerID: "anthropic", id: "claude-haiku-4-5", name: "Claude Haiku 4.5", variants: [] },
      { providerID: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", variants: ["low", "high", "max"] },
      { providerID: "anthropic", id: "claude-opus-4-6", name: "Claude Opus 4.6", variants: ["high", "max"] },
    ];
    expect(expectSameResolverOutput(anthropicCatalog)).toEqual({
      coordinator: "anthropic/claude-opus-4-6#high",
      worker: "anthropic/claude-sonnet-4-6#max",
      verifier: "anthropic/claude-opus-4-6#max",
      monitor: "anthropic/claude-haiku-4-5",
    });

    const openaiCatalog: GuiCatalogItem[] = [
      { providerID: "openai", id: "gpt-5-mini", variants: ["low"] },
      { providerID: "openai", id: "gpt-5.4", variants: ["high"] },
    ];
    expect(expectSameResolverOutput(openaiCatalog)).toEqual({
      coordinator: "openai/gpt-5.4#high",
      worker: "openai/gpt-5.4",
      verifier: "openai/gpt-5.4",
      monitor: "openai/gpt-5-mini",
    });

    // Tier matching and no-match fallback prefer opencode-go -> opencode -> other providers.
    const mixedOpencodeCatalog: GuiCatalogItem[] = [
      { providerID: "anthropic", id: "claude-opus-4-6", variants: ["high", "max"] },
      { providerID: "opencode", id: "claude-opus-4-6", variants: ["high", "max"] },
      { providerID: "opencode-go", id: "claude-sonnet-4-6", variants: ["max"] },
      { providerID: "anthropic", id: "claude-haiku-4-5", variants: [] },
      { providerID: "opencode", id: "gpt-5-nano", variants: [] },
    ];
    expect(expectSameResolverOutput(mixedOpencodeCatalog)).toEqual({
      coordinator: "opencode-go/claude-sonnet-4-6",
      worker: "opencode-go/claude-sonnet-4-6#max",
      verifier: "opencode-go/claude-sonnet-4-6#max",
      monitor: "opencode/gpt-5-nano",
    });

    // No-match fallback prefers free opencode/ over an earlier unrelated provider.
    const freeOpencodeOnly: GuiCatalogItem[] = [
      { providerID: "ollama", id: "llama3.3", variants: [] },
      { providerID: "opencode", id: "big-pickle", variants: [] },
      { providerID: "opencode", id: "gpt-5-nano", variants: [] },
    ];
    expect(expectSameResolverOutput(freeOpencodeOnly)).toEqual({
      coordinator: "opencode/big-pickle",
      worker: "opencode/big-pickle",
      verifier: "opencode/big-pickle",
      monitor: "opencode/gpt-5-nano",
    });
  });

  test("empty catalog resolves to fallbackSpec for every role", () => {
    expect(expectSameResolverOutput([])).toEqual({
      coordinator: "opencode-go/deepseek-v4.1-flash#high",
      worker: "opencode-go/muse-ember-1.1#max",
      verifier: "opencode-go/deepseek-v4.1-flash#max",
      monitor: "opencode-go/iceman-contributor-free",
    });
  });

  test("TS resolver also accepts {id} variant objects (raw host catalog shape)", () => {
    const catalog: RecommendedModelCatalogItem[] = [
      { providerID: "opencode-go", id: "deepseek-v4.1-flash", variants: [{ id: "low" }, { id: "high" }, { id: "max" }] },
      { providerID: "opencode-go", id: "muse-ember-1.1", variants: [{ id: "max" }] },
      { providerID: "opencode-go", id: "iceman-contributor-free", variants: [] },
    ];

    expect(resolveTs(catalog)).toEqual({
      coordinator: "opencode-go/deepseek-v4.1-flash#high",
      worker: "opencode-go/muse-ember-1.1#max",
      verifier: "opencode-go/deepseek-v4.1-flash#max",
      monitor: "opencode-go/iceman-contributor-free",
    });
  });
});
