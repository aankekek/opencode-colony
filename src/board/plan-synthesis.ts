import type { BoardPostRow, ColonyRow, ColonyTaskRow, MemberRow } from "../types.js";
import { isVerificationTask, isVerificationTaskLabel } from "../core/verification-tasks.js";

export { isVerificationTask };

export interface SynthesizePlanArgs {
  colony: Pick<ColonyRow, "title" | "objective" | "status">;
  members: Array<Pick<MemberRow, "id" | "name" | "role" | "state" | "brief">>;
  dbTasks: Array<Pick<ColonyTaskRow, "id" | "label" | "status" | "assignee_member_id" | "assignee_name">>;
  posts: Array<Pick<BoardPostRow, "colony_seq" | "author_name" | "body">>;
}

export interface SynthesizedColonyPlan {
  goal: { title: string; line: string };
  threads: Array<{
    id: string;
    title: string;
    goal: string;
    outcome: string;
    tasks: string[];
  }>;
  tasks: Record<string, string>;
}

export function shortenDisplayPaths(text: string): string {
  const input = String(text ?? "");
  if (!input) return "";
  const shortenSegments = (match: string): string => {
    const trailMatch = match.match(/[.,;:!?]+$/);
    const trail = trailMatch ? trailMatch[0] : "";
    const core = trail ? match.slice(0, -trail.length) : match;
    const segs = core.split(/[\\/]+/).filter(Boolean);
    const isWin = /^[A-Za-z]:$/.test(segs[0] ?? "");
    const pathSegs = isWin ? segs.slice(1) : segs;
    if (pathSegs.length < 3) return match;
    return `…/${pathSegs.slice(-2).join("/")}${trail}`;
  };
  return input
    .replace(/(?<![A-Za-z0-9_])[A-Za-z]:[\\/][^\s"'`<>|),;]+/g, shortenSegments)
    .replace(/(?<![A-Za-z0-9_:/])\/(?:[^\s"'`<>|),;/]+\/){2,}[^\s"'`<>|),;/]+/g, shortenSegments);
}

function clipText(text: string, maxLen: number): string {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  const slice = clean.slice(0, Math.max(1, maxLen - 1));
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxLen * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[,;:.–—-]+$/, "").trimEnd()}…`;
}

function shortTitle(text: string, maxLen = 40): string {
  return clipText(String(text ?? "").replace(/^\s*(?:[-*]|#+|\d+\.)\s+/, "").replace(/\*\*|__|`/g, ""), maxLen);
}

function cleanBriefTitle(brief: string, memberName: string): string {
  const raw = String(brief ?? "").trim();
  if (!raw) return "";
  const escapedName = memberName.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
  let s = raw
    .replace(/^\s*(?:\*\*|\*|`|_)?(?:you\s+(?:are|own|handle|drive|run|lead|manage)|your\s+(?:role|job|task|assignment|goal|focus)\s+is(?:\s+to)?|assignment\s*:|role\s*:|task\s*:)\s*/i, "");
  if (escapedName) {
    s = s.replace(new RegExp(`^[\`'"*]*@?${escapedName}(?![\\w-])[\`'"*]*\\s*(?:[,.:;–—-]|\\bis\\b)?\\s*`, "i"), "");
  }
  s = s
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .split(/(?<=[.!?])\s+|\r?\n/)[0] ?? "";
  s = s
    .replace(/^(?:responsible\s+for|tasked\s+with|assigned\s+to|in\s+charge\s+of)\s+/i, "")
    .replace(/^(?:the|a|an|this\s+colony's)\s+/i, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.+$/, "");
  if (!s) return "";
  return clipText(s.charAt(0).toUpperCase() + s.slice(1), 80);
}

function extractThreadOutcome(
  posts: Array<Pick<BoardPostRow, "colony_seq" | "author_name" | "body">>,
  memberNames: Set<string>,
  verifierNames: Set<string>,
): string {
  if (memberNames.size === 0 || posts.length === 0) return "";
  for (let i = posts.length - 1; i >= 0; i--) {
    const p = posts[i];
    if (!memberNames.has(p.author_name)) continue;
    const body = String(p.body ?? "").trim();
    if (!body) continue;
    const isVerifier = verifierNames.has(p.author_name);
    const hasDone = /(?:^|[\s*`_])\[done\](?:[\s*`_:,.\-–—]|$)/i.test(body);
    const hasPass = isVerifier
      ? /\b(?:PASS(?:ED)?|VERIFIED)\b/i.test(body)
      : /^(?:@[#A-Za-z0-9_-]+[\s,:–—-]*)*(?:\*\*|\*|`|_)*(?:PASS(?:ED)?|VERIFIED)\b/.test(body);
    if (!hasDone && !hasPass) continue;
    let cleaned = body;
    let prev: string;
    do {
      prev = cleaned;
      cleaned = cleaned
        .replace(/^\s*(?:@[#A-Za-z0-9_-]+[\s,:–—-]*)+/, "")
        .replace(/^\s*(?:\*\*|\*|`|_)*\[(?:done|verify)\](?:\*\*|\*|`|_)*[\s:,.\-–—]*/i, "");
    } while (cleaned !== prev);
    cleaned = cleaned
      .replace(/^\s*(?:[-*]|#+)\s+/gm, "")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/__([^_]+)__/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned) return clipText(shortenDisplayPaths(cleaned), 120);
  }
  return "";
}

/**
 * Identifies a verification plan task so it can be folded into the verifier's
 * Verification thread or have its completion derived from a fresh PASS.
 */
export function isUnassignedVerificationTask(
  task: Pick<ColonyTaskRow, "label" | "status" | "assignee_member_id" | "assignee_name">,
): boolean {
  if (task.status !== "open" || task.assignee_member_id != null || task.assignee_name != null) {
    return false;
  }
  return isVerificationTaskLabel(task.label);
}

export function synthesizeColonyPlan(args: SynthesizePlanArgs): SynthesizedColonyPlan {
  const { colony, members, dbTasks, posts } = args;
  const title = (colony.title ?? "").trim() || "Colony";
  const objective = (colony.objective ?? "").trim();
  const teamWorkers = members.filter(
    (m) => m.role !== "coordinator" && m.role !== "monitor" && m.role !== "narrator",
  );
  const verifierNames = new Set(teamWorkers.filter((m) => m.role === "verifier").map((m) => m.name));
  const memberNameById = new Map(members.map((m) => [m.id, m.name]));

  let goalLine = "";
  if (objective && objective.toLowerCase() !== title.toLowerCase()) {
    goalLine = clipText(objective, 120);
  } else if (dbTasks.length > 0) {
    const labels = dbTasks.slice(0, 3).map((t) => shortTitle(shortenDisplayPaths(t.label), 36));
    const more = dbTasks.length > 3 ? `, +${dbTasks.length - 3} more` : "";
    goalLine = clipText(`${dbTasks.length} ${dbTasks.length === 1 ? "task" : "tasks"} · ${labels.join(", ")}${more}`, 120);
  } else if (teamWorkers.length > 0) {
    const active = teamWorkers.filter((m) => m.state === "working");
    const listed = (active.length > 0 ? active : teamWorkers).slice(0, 4).map((m) => `@${m.name}`).join(", ");
    const countLabel = active.length > 0
      ? `${active.length} active`
      : `${teamWorkers.length} ${teamWorkers.length === 1 ? "worker" : "workers"}`;
    goalLine = clipText(`${countLabel} · ${listed}`, 120);
  }

  const tasksMap: Record<string, string> = {};
  for (const m of teamWorkers) {
    const assigned = dbTasks.filter(
      (t) => t.assignee_member_id === m.id || (t.assignee_name != null && t.assignee_name === m.name),
    );
    const taskTitle = assigned.length > 0
      ? shortTitle(shortenDisplayPaths(assigned[0].label), 80)
      : cleanBriefTitle(m.brief, m.name) || (m.role === "verifier" ? "Independent verification" : "");
    if (taskTitle) tasksMap[m.name] = taskTitle;
  }

  const threads: SynthesizedColonyPlan["threads"] = [];
  if (dbTasks.length > 0) {
    const assignedIds = new Set<string>();
    const assignedNames = new Set<string>();
    for (const t of dbTasks) {
      if (t.assignee_member_id) assignedIds.add(t.assignee_member_id);
      if (t.assignee_name) assignedNames.add(t.assignee_name);
    }

    const resolveTaskAssignee = (t: SynthesizePlanArgs["dbTasks"][number]): string | undefined =>
      t.assignee_name || (t.assignee_member_id ? memberNameById.get(t.assignee_member_id) : undefined);

    const unassigned = teamWorkers.filter(
      (m) => !assignedIds.has(m.id) && !assignedNames.has(m.name),
    );
    const unassignedVerifiers = unassigned.filter((m) => m.role === "verifier");
    const unassignedSupport = unassigned.filter((m) => m.role !== "verifier");

    const workerNames = new Set(
      teamWorkers.filter((m) => m.role === "worker").map((m) => m.name),
    );
    const isFoldableVerificationTask = (t: SynthesizePlanArgs["dbTasks"][number]): boolean => {
      if (!isVerificationTask(t)) return false;
      if (isUnassignedVerificationTask(t)) return true;
      // A verifier gate recorded as a worker unit belongs to the Verification
      // thread when an unassigned verifier is present.
      const assignee = resolveTaskAssignee(t);
      return Boolean(assignee && workerNames.has(assignee));
    };
    const foldedVerTasks =
      unassignedVerifiers.length > 0
        ? dbTasks.filter(isFoldableVerificationTask)
        : [];
    const foldedVerTaskIds = new Set(foldedVerTasks.map((t) => t.id));
    const displayTasks =
      foldedVerTaskIds.size > 0
        ? dbTasks.filter((t) => !foldedVerTaskIds.has(t.id))
        : dbTasks;

    for (const t of displayTasks.slice(0, 6)) {
      const assignee = resolveTaskAssignee(t);
      const authorSet = new Set<string>(assignee ? [assignee] : []);
      const displayLabel = shortenDisplayPaths(t.label);
      const title = shortTitle(displayLabel, 48);
      const fullClip = clipText(displayLabel, 110);
      const goal = fullClip.toLowerCase() !== title.toLowerCase() && displayLabel.length > 48 ? fullClip : "";
      threads.push({
        id: `task-thread-${t.id}`,
        title,
        goal,
        outcome: extractThreadOutcome(posts, authorSet, verifierNames),
        tasks: [`task-${t.id}`],
      });
    }

    if (displayTasks.length > 6) {
      const overflow = displayTasks.slice(6);
      const overflowAuthors = new Set<string>();
      for (const t of overflow) {
        const assignee = resolveTaskAssignee(t);
        if (assignee) overflowAuthors.add(assignee);
      }
      threads.push({
        id: "task-thread-more",
        title: `Remaining tasks (${overflow.length})`,
        goal: clipText(overflow.map((t) => shortenDisplayPaths(t.label)).slice(0, 3).join(", "), 100),
        outcome: extractThreadOutcome(posts, overflowAuthors, verifierNames),
        tasks: overflow.map((t) => `task-${t.id}`),
      });
    }

    if (unassignedVerifiers.length > 0) {
      const names = unassignedVerifiers.map((m) => m.name);
      const goal =
        foldedVerTasks.map((t) => shortTitle(shortenDisplayPaths(t.label), 100)).find(Boolean) ||
        unassignedVerifiers.map((m) => tasksMap[m.name]).find(Boolean) ||
        "Independent verification";
      threads.push({
        id: "thread-verification",
        title: "Verification",
        goal: clipText(goal, 100),
        outcome: extractThreadOutcome(posts, new Set(names), verifierNames),
        tasks: foldedVerTasks.length > 0 ? foldedVerTasks.map((t) => `task-${t.id}`) : names,
      });
    }
    if (unassignedSupport.length > 0) {
      const names = unassignedSupport.map((m) => m.name);
      const goal = unassignedSupport.map((m) => tasksMap[m.name]).find(Boolean) || "";
      threads.push({
        id: "thread-support",
        title: "Support",
        goal: clipText(goal, 100),
        outcome: extractThreadOutcome(posts, new Set(names), verifierNames),
        tasks: names,
      });
    }
  } else if (teamWorkers.length > 0) {
    for (const m of teamWorkers.slice(0, 6)) {
      const taskTitle = tasksMap[m.name] || "";
      threads.push({
        id: `worker-thread-${m.name}`,
        title: shortTitle(taskTitle || (m.role === "verifier" ? "Verification" : m.name), 40),
        goal: clipText(taskTitle, 100),
        outcome: extractThreadOutcome(posts, new Set([m.name]), verifierNames),
        tasks: [m.name],
      });
    }
    if (teamWorkers.length > 6) {
      const overflow = teamWorkers.slice(6);
      const names = overflow.map((m) => m.name);
      threads.push({
        id: "worker-thread-more",
        title: `Additional workers (${overflow.length})`,
        goal: clipText(names.map((n) => `@${n}`).slice(0, 4).join(", "), 100),
        outcome: extractThreadOutcome(posts, new Set(names), verifierNames),
        tasks: names,
      });
    }
  }

  return {
    goal: { title, line: goalLine },
    threads,
    tasks: tasksMap,
  };
}
