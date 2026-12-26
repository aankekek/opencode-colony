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
    preferredProviders: ["opencode-go", "opencode"],
    preferredVariant: undefined,
    fallbackSpec: "opencode-go/iceman-contributor-free",
  },
};

function variantId(variant: string | { id: string }): string {
  return typeof variant === "string" ? variant : variant.id;
}

/**
 * Resolve recommended model specs for each colony role from a model catalog.
 * Mirrors `resolveRecommendedRoleModels` in `gui/recommended_models.js` exactly,
 * including falling back to each target's `fallbackSpec` on no catalog match.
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
      const fb = fallback?.[role];
      result[role] = fb && fb.trim() ? fb.trim() : target.fallbackSpec;
    }
  }

  return result;
}
