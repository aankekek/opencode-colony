/**
 * TypeScript mirror of `gui/recommended_models.js` (targets + resolver).
 *
 * The zero-build GUI cannot import from `src/` (no `../` requires in
 * `gui/*.js`), so the RPC layer uses this copy. The two must stay in
 * lockstep — pinned by `test/recommended-models-lockstep.test.ts`, which
 * imports both implementations and deep-equals targets and resolver outputs.
 */

export type ColonyControlRole = "coordinator" | "worker" | "verifier" | "monitor";

/**
 * Catalog item as returned by `listAvailableModels` (`src/core/models.ts`):
 * `variants` are id strings there, but the raw host catalog carries
 * `{ id }` objects. Both are accepted; string entries keep GUI semantics.
 */
export interface RecommendedModelCatalogItem {
  providerID: string;
  id: string;
  name?: string;
  variants?: readonly (string | { id: string })[];
}

export interface RecommendedRoleTarget {
  role: ColonyControlRole;
  title: string;
  subtitle: string;
  displayLabel: string;
  patterns: RegExp[];
  tierPatterns: RegExp[];
  preferredProviders: string[];
  preferredVariant?: string;
  fallbackSpec: string;
}

export const ROLE_ORDER: readonly ColonyControlRole[] = ["coordinator", "worker", "verifier", "monitor"];

export const RECOMMENDED_ROLE_TARGETS: Record<ColonyControlRole, RecommendedRoleTarget> = {
  coordinator: {
    role: "coordinator",
    title: "Coordinator",
    subtitle: "@coordinator — leads planning, spawning & board coordination",
    displayLabel: "DeepSeek V4.1 Flash · high",
    patterns: [/^deepseek-v4\.1-flash$/i, /^deepseek[\s._-]*v?4\.1[\s._-]*flash$/i],
    tierPatterns: [
      /claude[\s._-]*opus/i,
      /claude[\s._-]*sonnet/i,
      /(?:^|\/)gpt-5(?:\.\d+)?(?:[\s._-]*pro)?$/i,
      /\bgpt-5(?:\.\d+)?(?![\s._-]*(?:mini|nano))\b/i,
      /gemini[\s._-]*\d+(?:\.\d+)?[\s._-]*pro/i,
      /(?:^|\/)(?:o3|o4-mini)\b/i,
      /deepseek[\s._-]*(?:r1|v[34]|reasoner)/i,
      /claude/i,
      /gpt-4o(?!.*mini)/i,
      /gemini/i,
    ],
    preferredProviders: ["opencode-go", "opencode"],
    preferredVariant: "high",
    fallbackSpec: "opencode-go/deepseek-v4.1-flash#high",
  },
  worker: {
    role: "worker",
    title: "Worker",
    subtitle: "@worker — executes tasks (changing mid-colony stops, switches & reruns)",
    displayLabel: "Muse Ember 1.1 · max",
    patterns: [/^muse-ember-1\.1$/i, /^muse[\s._-]*ember[\s._-]*1\.1$/i],
    tierPatterns: [
      /claude[\s._-]*sonnet/i,
      /codex/i,
      /(?:^|\/)gpt-5(?:\.\d+)?$/i,
      /\bgpt-5(?:\.\d+)?(?![\s._-]*(?:mini|nano))\b/i,
      /claude[\s._-]*opus/i,
      /gemini[\s._-]*\d+(?:\.\d+)?[\s._-]*pro/i,
      /deepseek[\s._-]*(?:coder|v[34]|chat)/i,
      /qwen.*coder/i,
      /claude/i,
      /gpt-4o(?!.*mini)/i,
      /gemini/i,
    ],
    preferredProviders: ["opencode-go", "opencode"],
    preferredVariant: "max",
    fallbackSpec: "opencode-go/muse-ember-1.1#max",
  },
  verifier: {
    role: "verifier",
    title: "Verifier",
    subtitle: "@verifier — independent verification gate (changing mid-colony stops, switches & reruns)",
    displayLabel: "DeepSeek V4.1 Flash · max",
    patterns: [/^deepseek-v4\.1-flash$/i, /^deepseek[\s._-]*v?4\.1[\s._-]*flash$/i],
    tierPatterns: [
      /claude[\s._-]*opus/i,
      /(?:^|\/)gpt-5(?:\.\d+)?(?:[\s._-]*pro)?$/i,
      /\bgpt-5(?:\.\d+)?(?![\s._-]*(?:mini|nano))\b/i,
      /claude[\s._-]*sonnet/i,
      /(?:^|\/)(?:o3|o4-mini)\b/i,
      /gemini[\s._-]*\d+(?:\.\d+)?[\s._-]*pro/i,
      /deepseek[\s._-]*(?:r1|v[34]|reasoner)/i,
      /claude/i,
      /gpt-4o(?!.*mini)/i,
      /gemini/i,
    ],
    preferredProviders: ["opencode-go", "opencode"],
    preferredVariant: "max",
    fallbackSpec: "opencode-go/deepseek-v4.1-flash#max",
  },
  monitor: {
    role: "monitor",
    title: "Monitor",
    subtitle: "@monitor — watches stalls and nudges blocked threads",
    displayLabel: "Iceman Contributor Free · default",
    patterns: [/^iceman-contributor-free$/i, /iceman[\s._-]*contributor[\s._-]*free/i],
    tierPatterns: [
      /(?:^|[\s._:/-])free(?:$|[\s._:/-])/i,
      /claude[\s._-]*haiku/i,
      /gpt-(?:5|4\.1|4o)[\s._-]*(?:mini|nano)/i,
      /gemini[\s._-]*\d+(?:\.\d+)?[\s._-]*flash/i,
      /(?:^|[\s._:/-])(?:mini|nano|flash|haiku|small|lite)(?:$|[\s._:/-])/i,
    ],
    preferredProviders: ["opencode-go", "opencode"],
    preferredVariant: undefined,
    fallbackSpec: "opencode-go/iceman-contributor-free",
  },
};

function variantId(variant: string | { id: string }): string {
  return typeof variant === "string" ? variant : variant.id;
}

function isCatalogSpec(
  models: readonly RecommendedModelCatalogItem[],
  spec: string | undefined,
): boolean {
  if (!spec || models.length === 0) return false;
  const trimmed = spec.trim();
  if (!trimmed) return false;
  const hashIdx = trimmed.indexOf("#");
  const base = hashIdx >= 0 ? trimmed.slice(0, hashIdx).trim() : trimmed;
  const variant = hashIdx >= 0 ? trimmed.slice(hashIdx + 1).trim() : "";
  const slashIdx = base.indexOf("/");
  if (slashIdx <= 0 || slashIdx >= base.length - 1) return false;
  const providerID = base.slice(0, slashIdx);
  const id = base.slice(slashIdx + 1);
  const match = models.find((m) => m.providerID === providerID && m.id === id);
  if (!match) return false;
  if (variant) {
    return (match.variants ?? []).map(variantId).includes(variant);
  }
  return true;
}

function findPreferredCatalogSpec(
  models: readonly RecommendedModelCatalogItem[],
  preferredProviders: readonly string[],
): string {
  for (const provider of preferredProviders) {
    const providerLower = provider.toLowerCase();
    const item = models.find(
      (m) => Boolean(m && m.providerID && m.id) && m.providerID.toLowerCase() === providerLower,
    );
    if (item) return `${item.providerID}/${item.id}`;
  }
  const first = models.find((m) => Boolean(m && m.providerID && m.id));
  return first ? `${first.providerID}/${first.id}` : "";
}

/**
 * Resolve recommended model specs for each colony role from a model catalog.
 * Mirrors `resolveRecommendedRoleModels` in `gui/recommended_models.js` exactly.
 * When `models` is non-empty, every resolved spec is guaranteed to exist in
 * `models` (never emitting an out-of-catalog `fallbackSpec`).
 */
export function resolveRecommendedRoleModels(
  models: readonly RecommendedModelCatalogItem[],
  fallback?: Partial<Record<ColonyControlRole, string>>,
): Record<ColonyControlRole, string> {
  const result = {} as Record<ColonyControlRole, string>;

  for (const role of ROLE_ORDER) {
    const target = RECOMMENDED_ROLE_TARGETS[role];
    let matched: RecommendedModelCatalogItem | undefined;

    for (const provider of target.preferredProviders) {
      const providerLower = provider.toLowerCase();
      for (const pattern of target.patterns) {
        matched =
          models.find((m) => m.providerID.toLowerCase() === providerLower && pattern.test(m.id)) ??
          models.find(
            (m) =>
              m.providerID.toLowerCase() === providerLower &&
              Boolean(m.name && pattern.test(m.name)),
          );
        if (matched) break;
      }
      if (matched) break;
    }

    if (!matched) {
      for (const pattern of target.patterns) {
        matched =
          models.find((m) => pattern.test(m.id)) ??
          models.find((m) => Boolean(m.name && pattern.test(m.name)));
        if (matched) break;
      }
    }

    if (!matched) {
      for (const provider of target.preferredProviders) {
        const providerLower = provider.toLowerCase();
        for (const pattern of target.tierPatterns) {
          matched =
            models.find((m) => m.providerID.toLowerCase() === providerLower && pattern.test(m.id)) ??
            models.find(
              (m) =>
                m.providerID.toLowerCase() === providerLower &&
                Boolean(m.name && pattern.test(m.name)),
            );
          if (matched) break;
        }
        if (matched) break;
      }
    }

    if (!matched) {
      for (const pattern of target.tierPatterns) {
        matched =
          models.find((m) => pattern.test(m.id)) ??
          models.find((m) => Boolean(m.name && pattern.test(m.name)));
        if (matched) break;
      }
    }

    if (matched) {
      const base = `${matched.providerID}/${matched.id}`;
      if (target.preferredVariant) {
        const preferredVariant = target.preferredVariant;
        const matchedVariant = (matched.variants ?? [])
          .map(variantId)
          .find((v) => v.toLowerCase() === preferredVariant.toLowerCase());
        result[role] = matchedVariant ? `${base}#${matchedVariant}` : base;
      } else {
        result[role] = base;
      }
    } else {
      const fb = fallback?.[role]?.trim();
      if (models.length > 0) {
        result[role] =
          fb && isCatalogSpec(models, fb)
            ? fb
            : findPreferredCatalogSpec(models, target.preferredProviders);
      } else {
        result[role] = fb ? fb : target.fallbackSpec;
      }
    }
  }

  return result;
}
