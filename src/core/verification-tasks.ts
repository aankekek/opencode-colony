import type { ColonyStatus, ColonyTaskRow, MemberRow } from "../types.js";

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

/**
 * The Board and Desktop show the same plan, including unassigned verification
 * gates and gates whose recorded completion predates new worker activity.
 */
export function resolvePlanTasks(
  tasks: ColonyTaskRow[],
  members: MemberRow[],
  colonyStatus: ColonyStatus,
  hasFreshPass: boolean,
) {
  const verifiers = members.filter((m) => m.role === "verifier");
  const unassigned = verifiers.filter(
    (m) => !tasks.some((t) => t.assignee_member_id === m.id || t.assignee_name === m.name),
  );
  const verifier =
    unassigned.find((m) => m.state !== "killed") ??
    unassigned[0] ??
    verifiers.find((m) => m.state !== "killed") ??
    verifiers[0];

  return tasks.map((task) => {
    const { id, seq, label } = task;
    if (!verifier || !isVerificationTask(task)) {
      return { id, seq, label, status: task.status, assignee: task.assignee_name };
    }
    const status: ColonyTaskRow["status"] =
      colonyStatus === "completed" || hasFreshPass
        ? "done"
        : verifier.state === "working"
          ? "assigned"
          : "open";
    return { id, seq, label, status, assignee: verifier.name };
  });
}
