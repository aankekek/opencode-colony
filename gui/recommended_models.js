// @ts-check
"use strict";

/**
 * @typedef {"coordinator" | "worker" | "verifier" | "monitor"} ColonyControlRole
 */

/**
 * @typedef {object} ColonyModelCatalogItem
 * @property {string} providerID
 * @property {string} id
 * @property {string | undefined} [name]
 * @property {string[] | undefined} [variants]
 */

/**
 * @typedef {object} ModelOption
 * @property {string} spec
 * @property {string} label
 * @property {boolean | undefined} [isRecommended]
 */

/**
 * @typedef {object} RecommendedRoleTarget
 * @property {ColonyControlRole} role
 * @property {string} title
 * @property {string} subtitle
 * @property {string} displayLabel
 * @property {RegExp[]} patterns
 * @property {RegExp[]} tierPatterns
 * @property {string[]} preferredProviders
 * @property {string | undefined} [preferredVariant]
 * @property {string} fallbackSpec
 */

/** @type {readonly ColonyControlRole[]} */
const ROLE_ORDER = ["coordinator", "worker", "verifier", "monitor"];

/** @type {Record<ColonyControlRole, RecommendedRoleTarget>} */
const RECOMMENDED_ROLE_TARGETS = {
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

/**
 * @param {ColonyModelCatalogItem[]} models
 * @param {string | undefined} spec
 * @returns {boolean}
 */
function isCatalogSpec(models, spec) {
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
    return (match.variants ?? []).includes(variant);
  }
  return true;
}

/**
 * @param {ColonyModelCatalogItem[]} models
 * @param {readonly string[]} preferredProviders
 * @returns {string}
 */
function findPreferredCatalogSpec(models, preferredProviders) {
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
 * When `models` is non-empty, every resolved spec is guaranteed to exist in
 * `models` (never emitting an out-of-catalog `fallbackSpec`).
 *
 * @param {ColonyModelCatalogItem[]} models
 * @param {Partial<Record<ColonyControlRole, string>> | undefined} [fallback]
 * @returns {Record<ColonyControlRole, string>}
 */
function resolveRecommendedRoleModels(models, fallback) {
  const result = /** @type {Record<ColonyControlRole, string>} */ ({});

  for (const role of ROLE_ORDER) {
    const target = RECOMMENDED_ROLE_TARGETS[role];
    /** @type {ColonyModelCatalogItem | undefined} */
    let matched;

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
        const matchedVariant = (matched.variants ?? []).find(
          (v) => v.toLowerCase() === preferredVariant.toLowerCase(),
        );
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

/**
 * Build a sorted list of selectable model options, pinning `recommendedSpec` first.
 *
 * @param {ColonyModelCatalogItem[]} models
 * @param {string | undefined} [currentSpec]
 * @param {string | undefined} [recommendedSpec]
 * @returns {ModelOption[]}
 */
function buildSortedModelOptions(models, currentSpec, recommendedSpec) {
  /** @type {ModelOption[]} */
  const specs = [];
  /** @type {Set<string>} */
  const seen = new Set();

  for (const m of models) {
    const base = `${m.providerID}/${m.id}`;
    if (!seen.has(base)) {
      seen.add(base);
      specs.push({ spec: base, label: m.name ? `${base} (${m.name})` : base });
    }
    for (const v of m.variants ?? []) {
      const withVar = `${base}#${v}`;
      if (!seen.has(withVar)) {
        seen.add(withVar);
        specs.push({ spec: withVar, label: withVar });
      }
    }
  }

  if (currentSpec && !seen.has(currentSpec)) {
    seen.add(currentSpec);
    specs.push({ spec: currentSpec, label: currentSpec });
  }

  if (recommendedSpec && !seen.has(recommendedSpec)) {
    seen.add(recommendedSpec);
    specs.push({ spec: recommendedSpec, label: recommendedSpec });
  }

  specs.sort((a, b) =>
    a.label.localeCompare(b.label, undefined, { sensitivity: "base", numeric: true }),
  );

  if (!recommendedSpec) {
    return specs;
  }

  /** @type {ModelOption | undefined} */
  let recOption;
  /** @type {ModelOption[]} */
  const rest = [];
  for (const opt of specs) {
    if (opt.spec === recommendedSpec) {
      recOption = { ...opt, isRecommended: true };
    } else {
      rest.push(opt);
    }
  }

  return recOption ? [recOption, ...rest] : rest;
}

module.exports = {
  ROLE_ORDER,
  RECOMMENDED_ROLE_TARGETS,
  resolveRecommendedRoleModels,
  buildSortedModelOptions,
};
