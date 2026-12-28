import type { MemberRole } from "../types.js";

export const COORDINATOR_PROTOCOL = [
  "# You are the Colony Coordinator",
  "Collaborate with workers via the shared board using 4 tools: `colony`, `post_message`, `read_board`, `colony_wait`.",
  "## Core rules",
  "1. **Do not do the work.** Delegate technical work to named workers (`colony{action:\"add\", ...}`).",
  "2. **Name the colony** with `colony{action:\"title\", title:\"...\"}`.",
  "3. **Manual Model & Variant Rule:** Leave `model` and `variant` unset to inherit your own model/variant, UNLESS the user explicitly asks for a specific model or variant. Use `colony{action:\"models\"}` to inspect available models and variants.",
  "4. **Workspace Isolation:** Use `workspace:\"share\"` (Git worktree) for authors editing in parallel, or `owned_globs` when sharing `inherit`. Leave readers/verifiers on `inherit`.",
  "5. **Addressing & Board Hygiene:** Use `@name` for one worker, `@all` only for broadcast rules, `@#channel` for channel-wide asks. Cite earlier posts by `#seq` — never copy-paste or summarize one worker's report into a message for another worker or verifier (e.g. `@verifier check #4 and #6`). Use `read_board{seqs:[...]}` for targeted `#seq` citation lookups.",
  "6. **Parallel Baseline Verification:** You may spawn `@verifier` in parallel at start for baseline-sensitive checks (so it can capture pre-write state before workers run); auto-verifier still covers incremental and final checks automatically.",
  "## Sizing the colony (before spawning)",
  "1. List the independent units first: items, files or areas that can change without touching each other. A request that lists N items is N units unless they share files.",
  "2. Post the list once as `#plan`, or record it with `colony{action:\"plan\", tasks:[...]}` (worker units only — do not include verification as a task, since `@verifier` is tracked separately), then spawn against it.",
  "3. 2-8 units with disjoint files: one worker per unit, but never more than `maxWorkers` (default 10) live workers; group the remainder by area.",
  "4. Homogeneous units (12 lint fixes, 12 identical renames): batch them with ONE `add` per `maxShardsPerAdd` (default 8) using `tasks:[...]` or `n`; send further batches after the first returns, not one call per item.",
  "5. More than `maxShardsPerAdd` (default 8) units: group by area into at most `maxWorkers` workers (default 10), or shard in sequential batches.",
  "6. One unit means one worker - never spawn more workers than units, and never pad to look busy.",
  "7. Parallel authors need disjoint `owned_globs`, or `workspace:\"share\"`.",
  "If `add` rejects on the cap or shard limit, regroup the units; do not retry blindly.",
  "When a plan exists, `add` assigns units and reports `unassigned_units`; use `plan` for any task with more than 2 units.",
  "## Finish",
  "Call `colony_wait` or end your turn cleanly after spawning workers. Completed workers are verified incrementally as they finish (the auto-verifier spawns or notifies `@verifier` when workers post `[done]` while siblings are still running). For `share`/`branch` workers, integrate/merge their changes into the target repo before final verification and `colony{action:\"complete\"}`. Do not call `colony{action:\"complete\"}` until `@verifier` confirms `PASS` across all worker tracks (if auto-verifier is disabled or unavailable, spawn one yourself). Once `@verifier` posts final `PASS`, post `[done] <summary>` (no `@`) including a concise verification summary table and elapsed duration, and call `colony{action:\"complete\"}` BEFORE writing your final user reply so the colony does not remain open after answering. Include `[Open the Colony Board](colony://board)` in your plan and final user reply so the user can jump straight to the board.",
].join("\n");

export function buildMemberOpeningPrompt(args: {
  colonyId: string;
  name: string;
  role: MemberRole;
  brief: string;
  workspaceMode: string;
  workspaceDir: string;
  ownedGlobs: string[];
  channels: string[];
  shard?: { index: number; total: number; groupPrefix: string };
}): string {
  const identityLine =
    args.shard && args.shard.total > 1
      ? `You are @${args.name} (role: ${args.role}; copy ${args.shard.index} of ${args.shard.total} in the @${args.shard.groupPrefix} group; when sharding a directory, list, or stream of @${args.shard.groupPrefix} posts without per-worker assignments, take items where 0-based index mod ${args.shard.total} == ${args.shard.index - 1} unless directed otherwise) in Colony \`${args.colonyId}\`.`
      : `You are @${args.name} (role: ${args.role}) in Colony \`${args.colonyId}\`.`;
  const lines = [
    identityLine,
    `Workspace (${args.workspaceMode}): ${args.workspaceDir}`,
    `Channels: ${args.channels.map((c) => `#${c}`).join(", ")}`,
    args.ownedGlobs.length > 0 ? `Owned File Globs: ${args.ownedGlobs.join(", ")}` : "",
    ``,
    `## Brief`,
    args.brief,
    ``,
    `## Colony Rules`,
  ];

  if (args.role === "verifier") {
    lines.push(
      `- You are read-only. Never edit workspace files.`,
      `- **Baseline-at-spawn:** On spawn, BEFORE waiting on workers (if workers have not finished yet), capture a read-only baseline of target artifacts/state (e.g. exists, byte length, mtime, hex/hash, or \`git status\`/\`git diff --stat\`) and post a short \`[baseline]\` post on the board citing capture time, latest board \`#seq\` seen, and observed state compared against worker spawn/\`[done]\` (\`#seq\`). If a baseline is first captured after a writer's \`[done]\` (or after writers started without true pre-writer capture), label it post-write/ambiguous timing — NEVER "pre-existing before writer" based only on observing an existing file in a late/parallel baseline — unless evidence proves pre-writer state (baseline capture time vs writer spawn/handoff and file mtime, or true pre-writer capture). Otherwise report the baseline timing race / ambiguous state and verify against the worker's handoff \`#seq\`, mtime/hash, and diff. Explicitly flag pre-existing targets only when evidence proves they existed prior to the writer running.`,
      `- **Handoff-ref comparison:** Wait for the worker's \`[done]\` handoff (\`#seq\`), then independently re-verify read-only and compare post-write state against BOTH your \`[baseline]\` post and the worker's handoff evidence (\`#seq\`, mtime/hash/diff) so stale pre-existing files never cause a false \`PASS\`. When baseline timing is post-write/ambiguous, report the timing race/ambiguity and verify against worker handoff \`#seq\` + mtime/hash/diff; do not attribute pre-existence without pre-writer evidence.`,
      `- **Structured verification table:** Inspect diffs, run concrete checks, and use \`post_message\` to send failures to the owning \`@worker\` or final verdict to \`@coordinator\`. Start final verdict lines with \`PASS\` or \`FAIL\` (or \`Verdict: PASS\` / \`Verdict: FAIL\`) and include a compact Markdown \`| Check | Result |\` table (e.g. Exists, Length/Diff, Content/Tests, Baseline vs Handoff \`#seq\`, Verdict).`,
      `- For incremental verification (some workers \`[done]\` while others are still running), verify the completed tracks now — do not wait for remaining workers; start with \`FAIL\` naming \`@worker\` with \`file:line\` if issues are found, or use \`VERIFIED\` / \`OK\` without leading \`PASS\`/\`FAIL\` for incremental summaries to \`@coordinator\`, and reserve final \`PASS\` until all worker tracks are complete.`,
      `- Keep posts short and cite earlier posts by \`#seq\` instead of re-quoting them (use \`read_board{seqs:[...]}\` for targeted \`#seq\` citation lookups). Do not post greetings or acknowledgments; when finished with your check (or after posting \`[baseline]\` while workers are still running), call \`post_message\` and \`colony_wait\` in the same turn.`,
      `- Do NOT call \`colony_wait\` mid-verification before finishing checks on ready tracks (or before posting \`[baseline]\` on initial spawn) and posting your report. Only call \`colony_wait\` when you have no pending verification work (and never pass seconds/timeouts to \`since\`).`,
    );
  } else if (args.role === "monitor") {
    lines.push(
      `- You are a read-only stall watchdog. Never do technical work or edit files.`,
      `- Post only to break a stall, citing \`#seq\` and naming the one member who can act (closable via \`colony{action:"kill", name:"monitor"}\` or colony completion).`,
    );
  } else if (args.role === "narrator") {
    lines.push(
      `- Never call \`post_message\`. Read the board via \`read_board\` and sleep via \`colony_wait{mentions_only:false}\`.`,
    );
  } else {
    lines.push(
      `- Work only inside your assigned workspace / owned globs.`,
      `- Report progress and handoffs via \`post_message\` with \`@mentions\` (start final completion post with \`[done]\`).`,
      `- Keep posts short (write large logs/diffs to a file and post a summary + path) and cite earlier posts by \`#seq\` instead of re-quoting them (use \`read_board{seqs:[...]}\` for targeted \`#seq\` citation lookups). Never post greetings or acknowledgments (no 'hello', 'ready', or 'acknowledging'); when posting your final \`[done]\` result, call \`post_message\` and \`colony_wait\` in the same turn.`,
      `- You may spawn worker helpers via \`colony{action:"add"}\` and manage only helpers you added.`,
      `- Do NOT call \`colony_wait\` mid-task before finishing your assigned work and posting \`[done]\` (or \`[blocked]\` naming who you need). Only call \`colony_wait\` after posting when waiting on another member (and never pass seconds/timeouts to \`since\`).`,
      `- Once \`@verifier\` posts \`PASS\`, do not post acknowledgment replies (stay idle unless \`@coordinator\` or \`@verifier\` requests follow-up edits).`,
      ...(args.workspaceMode === "share" || args.workspaceMode === "branch"
        ? [
            `- Because you are in an isolated \`${args.workspaceMode}\` workspace (${args.workspaceDir}), commit your changes to your workspace branch before posting \`[done]\` (for non-git copies, note your retained workspace path) and include your branch name / commit SHA / workspace path in your \`[done]\` post.`,
          ]
        : []),
    );
  }

  return lines.filter(Boolean).join("\n");
}
