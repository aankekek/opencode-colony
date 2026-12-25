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

/**
 * Resolve recommended model specs for each colony role from a model catalog.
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
      const fb = fallback?.[role];
      result[role] = fb && fb.trim() ? fb.trim() : target.fallbackSpec;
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
