import type { ColonyTaskRow } from "../types.js";

const VERIFICATION_TASK_RE =
  /^(?:(?:independent|final|read[- ]?only)\s+)?verification\b|^(?:(?:independent|final|read[- ]?only)\s+)?verif(?:y|ying)(?:\b\s*[:\-–—]|\s+(?:all\b|worker\b|workers\b|diffs?\b|changes?\b|output\b|results?\b|tracks?\b|colony\b))/i;

/**
 * Returns true when a plan unit label describes a colony verification gate
 * (e.g. "Verification ...", "Independent verification", "verify: ...",
 * "verify all workers"). Ordinary feature tasks such as "Verify user token in
 * auth.ts" do not match.
 */
export function isVerificationTaskLabel(label: unknown): boolean {
  const cleaned = String(label ?? "")
    .replace(/^\s*(?:[-*]|#+|\d+[.)])\s+/, "")
    .replace(/\*\*|__|`/g, "")
    .trim();
  return VERIFICATION_TASK_RE.test(cleaned);
}

export function isVerificationTask(task: Pick<ColonyTaskRow, "label">): boolean {
  return isVerificationTaskLabel(task.label);
}
