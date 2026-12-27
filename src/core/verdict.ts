import { stripFencedCodeBlocks } from "./mentions.js";

export type VerifierVerdict = "PASS" | "FAIL";
const BLOCKQUOTE_LINE_RE = /^\s*>/;
const MARKDOWN_WRAPPERS_RE = /\*\*|__|\*|_|`/g;
const LEADING_PREFIX_RE = /^(?:#+\s*|[-*]\s+|\d+\.\s+|@[a-zA-Z0-9._-]+\s+|\[(?:done|verify|verifier)\]\s*)*/i;
const LABELED_VERDICT_RE = /(?:^|\b)(?:final\s+)?(?:verdict|status|result)\s*[:=\-–—]\s*(PASS|FAIL)(?=$|[\s:–—.,!;(-])/gi;
const LINE_START_VERDICT_RE = /^(PASS|FAIL)(?=$|[\s:–—.,!;(-])/i;
const QUALIFIED_SUFFIX_RE = /^\s*(?:[:–—.,!;(-]\s*)*(?:withheld|pending|deferred|not\s+yet|or\s+(?:fail|pass))\b/i;
const DONE_HANDOFF_LINE_RE =
  /^\s*(?:@[A-Za-z0-9_.-]+(?:\s*[,:]?\s*@[A-Za-z0-9_.-]+)*\s*[:—–,-]?\s*)?\[done\]/i;

/**
 * Returns true when a board post contains an explicit, line-anchored `[done]` handoff.
 * Ignores fenced code blocks (backtick or tilde) and markdown blockquotes.
 */
export function isDoneHandoffText(text: string): boolean {
  const withoutFences = stripFencedCodeBlocks(text);
  for (const rawLine of withoutFences.split(/\r?\n/)) {
    if (BLOCKQUOTE_LINE_RE.test(rawLine)) continue;
    if (DONE_HANDOFF_LINE_RE.test(rawLine)) return true;
  }
  return false;
}

function isUnqualifiedVerdict(rest: string): boolean {
  return !QUALIFIED_SUFFIX_RE.test(rest);
}

/**
 * Parses an explicit verifier verdict (`PASS` or `FAIL`) from a board post body.
 * Ignores fenced code blocks, markdown blockquotes, and incidental prose mentions.
 * Scans top-to-bottom and returns the last explicit, unqualified verdict found.
 */
export function parseVerifierVerdict(body: string): VerifierVerdict | undefined {
  const withoutFences = stripFencedCodeBlocks(body);
  const lines = withoutFences.split(/\r?\n/);
  let verdict: VerifierVerdict | undefined;

  for (const rawLine of lines) {
    if (BLOCKQUOTE_LINE_RE.test(rawLine)) continue;
    const line = rawLine.replace(MARKDOWN_WRAPPERS_RE, "").trim();
    if (!line) continue;

    const stripped = line.replace(LEADING_PREFIX_RE, "").trim();
    const startMatch = LINE_START_VERDICT_RE.exec(stripped);
    if (startMatch) {
      const rest = stripped.slice(startMatch[0].length);
      if (isUnqualifiedVerdict(rest)) {
        verdict = startMatch[1].toUpperCase() as VerifierVerdict;
      }
    }

    LABELED_VERDICT_RE.lastIndex = 0;
    let labeledMatch: RegExpExecArray | null;
    while ((labeledMatch = LABELED_VERDICT_RE.exec(line)) !== null) {
      const rest = line.slice(labeledMatch.index + labeledMatch[0].length);
      if (isUnqualifiedVerdict(rest)) {
        verdict = labeledMatch[1].toUpperCase() as VerifierVerdict;
      }
    }
  }

  return verdict;
}
