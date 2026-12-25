import type { ColonyBoardDB } from "../storage/db.js";
import type { BoardPostRow, MemberRow } from "../types.js";

export interface ParsedMentions {
  memberMentions: string[];
  channelMentions: string[];
  isAll: boolean;
}

/**
 * Parses @name, @prefix, @all/@everyone, and @#channel from post text.
 */
export function parseMentionsFromText(text: string): ParsedMentions {
  const memberMentions = new Set<string>();
  const channelMentions = new Set<string>();
  let isAll = false;

  const chanRegex = /(?:^|[\s(])@#([a-zA-Z0-9_-]{1,32})\b/g;
  let m: RegExpExecArray | null;
  while ((m = chanRegex.exec(text)) !== null) {
    const ch = m[1].toLowerCase();
    if (ch === "main") {
      throw new Error(`@#main is not allowed; use @all to address everyone.`);
    }
    channelMentions.add(ch);
  }

  const userRegex = /(?:^|[\s([*`'"/])@([a-zA-Z0-9_-]{1,32})(?=$|[\s,.:;!?)\]*`'"—–/])/g;
  while ((m = userRegex.exec(text)) !== null) {
    const name = m[1].toLowerCase();
    if (name === "all" || name === "everyone") {
      isAll = true;
    } else {
      memberMentions.add(name);
    }
  }

  return {
    memberMentions: Array.from(memberMentions),
    channelMentions: Array.from(channelMentions),
    isAll,
  };
}

/**
 * Resolves which live members should be woken by a post.
 */
export function resolveWakeTargets(
  db: ColonyBoardDB,
  colonyId: string,
  authorName: string,
  channel: string,
  parsed: ParsedMentions,
): MemberRow[] {
  const liveMembers = db.listMembers(colonyId, false);
  const hasLiteralVerifier = liveMembers.some((m) => m.name === "verifier");
  const targets = new Map<string, MemberRow>();

  for (const m of liveMembers) {
    if (m.name === authorName) continue;

    const isGlobalRole = m.role === "coordinator" || m.role === "monitor" || m.role === "narrator";
    const memberChannels = isGlobalRole ? [] : db.getMemberChannels(colonyId, m.id);
    if (!isGlobalRole && channel !== "main" && !memberChannels.includes(channel)) {
      continue;
    }

    // 1. @all wakes every live member
    if (parsed.isAll) {
      targets.set(m.id, m);
      continue;
    }

    // 2. Direct @name, group @prefix (for sharded <prefix>-1..<prefix>-k), or @verifier alias
    const directHit = parsed.memberMentions.some(
      (mention) =>
        m.name === mention ||
        (m.group_prefix !== null && m.group_prefix === mention) ||
        (!hasLiteralVerifier && mention === "verifier" && m.role === "verifier"),
    );
    if (directHit) {
      targets.set(m.id, m);
      continue;
    }

    // 3. @#channel wakes subscribers of that channel (+ coordinator/monitor/narrator)
    if (parsed.channelMentions.length > 0) {
      const channelHit = parsed.channelMentions.some((ch) => {
        const chRow = db.getChannel(colonyId, ch);
        if (!chRow || chRow.archived) return false;
        return isGlobalRole || memberChannels.includes(ch);
      });
      if (channelHit) {
        targets.set(m.id, m);
        continue;
      }
    }

    // 4. Members parked with wake_mode='any' wake on any post in their visible channels
    if (m.wake_mode === "any" && m.state === "waiting") {
      if (isGlobalRole || channel === "main" || memberChannels.includes(channel)) {
        targets.set(m.id, m);
      }
    }
  }

  return Array.from(targets.values());
}

/**
 * Race-free check for colony_wait: returns matching posts already on the board after `sinceSeq`.
 */
function safeParseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function checkPendingWakePosts(
  db: ColonyBoardDB,
  member: MemberRow,
  sinceSeq: number,
  mentionsOnly: boolean,
): BoardPostRow[] {
  const isGlobalRole = member.role === "coordinator" || member.role === "monitor" || member.role === "narrator";
  const channelsFilter = isGlobalRole ? "*" : db.getMemberChannels(member.colony_id, member.id);
  const allPosts: BoardPostRow[] = [];
  let cursor = sinceSeq;
  for (let page = 0; page < 50; page++) {
    const { posts, hasMore } = db.getPostsPage(member.colony_id, cursor, 100, channelsFilter);
    if (posts.length === 0) break;
    allPosts.push(...posts);
    cursor = posts[posts.length - 1].colony_seq;
    if (!hasMore) break;
  }
  const others = allPosts.filter((p) => p.author_name !== member.name);

  if (!mentionsOnly) {
    return others;
  }

  const myChannels = isGlobalRole
    ? []
    : Array.isArray(channelsFilter)
      ? channelsFilter
      : db.getMemberChannels(member.colony_id, member.id);
  const activeChannelCache = new Map<string, boolean>();
  const isActiveChannel = (ch: string): boolean => {
    let active = activeChannelCache.get(ch);
    if (active === undefined) {
      const chRow = db.getChannel(member.colony_id, ch);
      active = Boolean(chRow && !chRow.archived);
      activeChannelCache.set(ch, active);
    }
    return active;
  };

  let matchesVerifierAlias: boolean | undefined;
  const checkVerifierAlias = (): boolean => {
    if (matchesVerifierAlias !== undefined) return matchesVerifierAlias;
    matchesVerifierAlias =
      member.role === "verifier" && typeof db.listMembers === "function"
        ? !db.listMembers(member.colony_id, false).some((m) => m.name === "verifier")
        : false;
    return matchesVerifierAlias;
  };

  return others.filter((p) => {
    if (p.is_all === 1) return true;
    const mentions = safeParseStringArray(p.mentions_json);
    if (mentions.includes(member.name) || (member.group_prefix && mentions.includes(member.group_prefix))) {
      return true;
    }
    if (member.role === "verifier" && mentions.includes("verifier") && checkVerifierAlias()) {
      return true;
    }
    const chMentions = safeParseStringArray(p.channel_mentions_json);
    if (chMentions.length > 0) {
      return chMentions.some((ch) => isActiveChannel(ch) && (isGlobalRole || myChannels.includes(ch)));
    }
    return false;
  });
}
