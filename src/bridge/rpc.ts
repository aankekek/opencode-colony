import type { Rpc } from "@opencode/plugin/rpc";

export interface ColonyBoardInfo {
  url: string;
  token: string;
  colonyId: string;
  title: string;
  status: string;
  activeCount: number;
}

export interface ColonySnapshotMember {
  id: string;
  handle: string;
  name: string;
  generation: number;
  role: string;
  model: string;
  variant: string | null;
  state: string;
  paused_quota: boolean;
  track_status: string;
  session_id: string | null;
  owned_globs: string[];
  workspace_mode: string;
  last_active_at: number | null;
  activity: string | null;
}

export interface ColonySnapshotPost {
  seq: number;
  channel: string;
  author: string;
  mentions: string[];
  channel_mentions: string[];
  is_all: boolean;
  body: string;
  created_at: number;
}

export interface ColonySnapshotFileLock {
  id: number;
  glob_pattern: string;
  owner_handle: string;
  owner_member_id: string;
  claimed_at: number;
}

export interface ColonySnapshot {
  colony: {
    id: string;
    title: string;
    objective: string | null;
    status: string;
    created_at: number;
    updated_at: number;
  } | null;
  boardUrl: string;
  head: number;
  stalled?: boolean;
  verifierStatus?: "PASS" | "FAIL" | null;
  taskProgress?: { done: number; total: number };
  autoAllowShell?: boolean;
  autoSpawnMonitor?: boolean;
  members: ColonySnapshotMember[];
  board_posts: ColonySnapshotPost[];
  file_locks: ColonySnapshotFileLock[];
}

export interface ColonyListItem {
  id: string;
  title: string;
  status: string;
  created_at: number;
  updated_at: number;
  member_count: number;
  post_count: number;
}

export type ColonyChangedEvent = {
  colonyId: string;
  reason: string;
  seq?: number;
  handle?: string;
  summary?: string;
};

export interface ColonyModelCatalogItem {
  providerID: string;
  id: string;
  name?: string;
  variants: string[];
}

export interface ColonyRoleConfig {
  colonyId: string | null;
  colonyTitle: string | null;
  colonyStatus: string;
  autoSpawnVerifier?: boolean;
  autoAllowShell?: boolean;
  autoSpawnMonitor?: boolean;
  roleModels: {
    coordinator: string;
    worker: string;
    verifier: string;
    monitor: string;
    narrator?: string;
  };
  configuredRoleModels?: Partial<Record<"coordinator" | "worker" | "verifier" | "monitor" | "narrator", string>>;
  recommendedRoleModels?: Partial<Record<"coordinator" | "worker" | "verifier" | "monitor", string>>;
  models: ColonyModelCatalogItem[];
}

export interface SetRoleModelResult {
  ok: boolean;
  role: string;
  model: string;
  switchedMembers: string[];
  rerunMembers: string[];
  error?: string;
}

export type UninstallCategoryId =
  | "pluginRegistration"
  | "gitWorktreesAndBranches"
  | "runtimeData"
  | "buildArtifacts"
  | "tempFiles";

const UNINSTALL_CATEGORY_IDS: readonly UninstallCategoryId[] = [
  "pluginRegistration",
  "gitWorktreesAndBranches",
  "runtimeData",
  "buildArtifacts",
  "tempFiles",
];

export type UninstallSelection = Record<UninstallCategoryId, boolean>;

export interface UninstallPlanItem {
  path: string;
  kind: "edit-config" | "delete-file" | "delete-dir" | "git-worktree" | "git-branch";
  detail: string;
  sizeBytes?: number;
  /** SHA-256 of a config file's preview-time contents (config items only).
   * Lets execution detect post-preview changes that parsed-settings
   * classification cannot see (comments, $schema, formatting). */
  contentHash?: string;
}

export interface UninstallPlanCategory {
  id: UninstallCategoryId;
  title: string;
  description: string;
  defaultChecked: boolean;
  items: UninstallPlanItem[];
}

export interface UninstallPlan {
  workspaceRoot: string;
  pluginRoot: string;
  runtimeDataDir: string;
  categories: UninstallPlanCategory[];
  preserved: string[];
  reloadCommands: string[];
  /** RPC preview only: short-lived, single-use confirmation token. */
  confirmationNonce?: string;
}

export interface UninstallVerificationCheck {
  id: string;
  label: string;
  passed: boolean;
  detail: string;
}

export interface UninstallResult {
  ok: boolean;
  removed: string[];
  edited: string[];
  skipped: string[];
  errors: string[];
  verification: UninstallVerificationCheck[];
  nextSteps: string[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function standardSchema<T>(validate: (value: unknown) => string | null) {
  return {
    "~standard": {
      version: 1 as const,
      vendor: "opencode-colony",
      validate(value: unknown): { value: T } | { issues: readonly { message: string }[] } {
        const issue = validate(value);
        return issue ? { issues: [{ message: issue }] } : { value: value as T };
      },
    },
  };
}

function optionalObjectSchema<T>(validate: (value: Record<string, unknown>) => string | null) {
  return {
    "~standard": {
      version: 1 as const,
      vendor: "opencode-colony",
      validate(value: unknown): { value: T } | { issues: readonly { message: string }[] } {
        const normalized = value === undefined ? {} : value;
        if (!isObject(normalized)) {
          return { issues: [{ message: "input must be an object" }] };
        }
        const issue = validate(normalized);
        return issue ? { issues: [{ message: issue }] } : { value: normalized as T };
      },
    },
  };
}

export const COLONY_RPC_DEF = {
  id: "local.opencode-colony",
  methods: {
    getBoardInfo: {
      input: optionalObjectSchema<Record<string, never>>(() => null),
      output: standardSchema<ColonyBoardInfo>((v) =>
        isObject(v) && typeof v.url === "string" && typeof v.colonyId === "string"
          ? null
          : "output must be ColonyBoardInfo",
      ),
    },
    getColonySnapshot: {
      input: optionalObjectSchema<{ sessionId?: string; colonyId?: string }>((v) => {
        if (v.sessionId !== undefined && typeof v.sessionId !== "string") {
          return "sessionId must be a string";
        }
        if (v.colonyId !== undefined && typeof v.colonyId !== "string") {
          return "colonyId must be a string";
        }
        return null;
      }),
      output: standardSchema<ColonySnapshot>((v) =>
        isObject(v) && Array.isArray(v.members) && Array.isArray(v.board_posts) && Array.isArray(v.file_locks)
          ? null
          : "output must be ColonySnapshot",
      ),
    },
    listColonies: {
      input: optionalObjectSchema<{ limit?: number }>((v) =>
        v.limit !== undefined && typeof v.limit !== "number" ? "limit must be a number" : null,
      ),
      output: standardSchema<{ colonies: ColonyListItem[] }>((v) =>
        isObject(v) && Array.isArray(v.colonies) ? null : "output must contain colonies array",
      ),
    },
    completeColony: {
      input: optionalObjectSchema<{
        colonyId: string;
        summary?: string;
        callerSessionId: string;
        exitSession?: boolean;
        sessionId?: string;
      }>((v) => {
        if (typeof v.colonyId !== "string") return "colonyId must be a string";
        if (typeof v.callerSessionId !== "string" || !v.callerSessionId.trim()) {
          return "callerSessionId is required";
        }
        if (v.exitSession !== undefined && typeof v.exitSession !== "boolean") {
          return "exitSession must be a boolean";
        }
        if (v.sessionId !== undefined && typeof v.sessionId !== "string") {
          return "sessionId must be a string";
        }
        return null;
      }),
      output: standardSchema<{ ok: boolean; error?: string }>((v) =>
        isObject(v) && typeof v.ok === "boolean" ? null : "output must contain ok boolean",
      ),
    },
    killMember: {
      input: optionalObjectSchema<{ colonyId: string; handle: string; reason?: string; callerSessionId: string }>((v) => {
        if (typeof v.colonyId !== "string") return "colonyId must be a string";
        if (typeof v.handle !== "string") return "handle must be a string";
        if (typeof v.callerSessionId !== "string" || !v.callerSessionId.trim()) {
          return "callerSessionId is required";
        }
        return null;
      }),
      output: standardSchema<{ ok: boolean; error?: string }>((v) =>
        isObject(v) && typeof v.ok === "boolean" ? null : "output must contain ok boolean",
      ),
    },
    getRoleConfig: {
      input: optionalObjectSchema<{ sessionId?: string; colonyId?: string }>((v) => {
        if (v.sessionId !== undefined && typeof v.sessionId !== "string") {
          return "sessionId must be a string";
        }
        if (v.colonyId !== undefined && typeof v.colonyId !== "string") {
          return "colonyId must be a string";
        }
        return null;
      }),
      output: standardSchema<ColonyRoleConfig>((v) =>
        isObject(v) && isObject(v.roleModels) && Array.isArray(v.models) ? null : "output must be ColonyRoleConfig",
      ),
    },
    setRoleModel: {
      input: optionalObjectSchema<{ role: string; model: string; colonyId?: string; sessionId?: string }>((v) => {
        if (typeof v.role !== "string") return "role must be a string";
        if (typeof v.model !== "string") return "model must be a string";
        if (v.colonyId !== undefined && typeof v.colonyId !== "string") return "colonyId must be a string";
        if (v.sessionId !== undefined && typeof v.sessionId !== "string") return "sessionId must be a string";
        return null;
      }),
      output: standardSchema<SetRoleModelResult>((v) =>
        isObject(v) && typeof v.ok === "boolean" ? null : "output must be SetRoleModelResult",
      ),
    },
    setAutoSpawnVerifier: {
      input: optionalObjectSchema<{ enabled: boolean }>((v) =>
        typeof v.enabled === "boolean" ? null : "enabled must be a boolean",
      ),
      output: standardSchema<{ ok: boolean; autoSpawnVerifier: boolean }>((v) =>
        isObject(v) && typeof v.ok === "boolean" && typeof v.autoSpawnVerifier === "boolean"
          ? null
          : "output must contain ok and autoSpawnVerifier booleans",
      ),
    },
    setAutoAllowShell: {
      input: optionalObjectSchema<{ enabled: boolean }>((v) =>
        typeof v.enabled === "boolean" ? null : "enabled must be a boolean",
      ),
      output: standardSchema<{ ok: boolean; autoAllowShell: boolean }>((v) =>
        isObject(v) && typeof v.ok === "boolean" && typeof v.autoAllowShell === "boolean"
          ? null
          : "output must contain ok and autoAllowShell booleans",
      ),
    },
    setAutoSpawnMonitor: {
      input: optionalObjectSchema<{ enabled: boolean }>((v) =>
        typeof v.enabled === "boolean" ? null : "enabled must be a boolean",
      ),
      output: standardSchema<{ ok: boolean; autoSpawnMonitor: boolean }>((v) =>
        isObject(v) && typeof v.ok === "boolean" && typeof v.autoSpawnMonitor === "boolean"
          ? null
          : "output must contain ok and autoSpawnMonitor booleans",
      ),
    },
    previewUninstall: {
      input: optionalObjectSchema<Record<string, never>>(() => null),
      output: standardSchema<UninstallPlan>((v) =>
        isObject(v) && Array.isArray(v.categories) && Array.isArray(v.preserved) &&
        typeof v.confirmationNonce === "string" && v.confirmationNonce.length > 0
          ? null
          : "output must be UninstallPlan with confirmationNonce",
      ),
    },
    executeUninstall: {
      input: optionalObjectSchema<{ categories?: Partial<UninstallSelection>; confirmationNonce?: string }>((v) => {
        if (v.categories !== undefined) {
          if (!isObject(v.categories)) {
            return "categories must be an object";
          }
          for (const [key, value] of Object.entries(v.categories)) {
            if (!UNINSTALL_CATEGORY_IDS.includes(key as UninstallCategoryId)) {
              return `categories contains unknown key: ${key}`;
            }
            if (value !== undefined && typeof value !== "boolean") {
              return `categories.${key} must be a boolean`;
            }
          }
        }
        if (typeof v.confirmationNonce !== "string" || !v.confirmationNonce.trim()) {
          return "confirmationNonce is required";
        }
        return null;
      }),
      output: standardSchema<UninstallResult>((v) =>
        isObject(v) && typeof v.ok === "boolean" && Array.isArray(v.verification)
          ? null
          : "output must be UninstallResult",
      ),
    },
  },
  events: {
    changed: {
      schema: standardSchema<ColonyChangedEvent>((v) =>
        isObject(v) && typeof v.colonyId === "string" && typeof v.reason === "string"
          ? null
          : "event must contain colonyId and reason",
      ),
    },
  },
} as const satisfies Rpc.PortableDefinition;

export default COLONY_RPC_DEF;
