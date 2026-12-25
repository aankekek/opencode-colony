# `src/core/` — Pure Domain Logic

Stateless rules, parsers, permission policy, prompt templates, and path/glob security helpers.

| File | Contract |
| --- | --- |
| [mentions.ts](mentions.ts) | `stripFencedCodeBlocks()`, `parseMentionsFromText()`, `resolveWakeTargets()`, `checkPendingWakePosts()` (fence-aware `@name`, `@prefix`, `@all`, `@#channel`) |
| [models.ts](models.ts) | `parseModelSpec()`, `formatModelSpec()`, `listAvailableModels()`, `resolveAndValidateModel()` (`provider/model#variant`) |
| [policy.ts](policy.ts) | `WRITE_TOOLS`, `SHELL_TOOLS`, `looksLikeWriteTool()`, `resolveEffectivePluginOptions()`, `effectiveShellPolicy()`, `buildRolePermissions()`, `evaluateActionForMember()`, `evaluateActionForUnregisteredSession()` |
| [prompts.ts](prompts.ts) | `COORDINATOR_PROTOCOL`, `buildMemberOpeningPrompt()` (role-specific rules for coordinator/worker/verifier/monitor/narrator) |
| [security.ts](security.ts) | Handle/channel validation, symlink-safe `resolveSafeWorkspacePath()`, `globToRegExp()`, `globsPotentiallyOverlap()`, `extractTargetPaths()`, `tightenEffect()` |
| [verdict.ts](verdict.ts) | `parseVerifierVerdict()` (`PASS` / `FAIL`) |

## Key Invariants

- Never widen shell permissions unless `overrideShellAllow === true`.
- Unknown write-like tools (`looksLikeWriteTool()`) fail closed.
- Windows path comparisons are case-insensitive.

## Tests

[policy-and-security.test.ts](../../test/policy-and-security.test.ts), [shell-defaults.test.ts](../../test/shell-defaults.test.ts), [security-and-models.test.ts](../../test/security-and-models.test.ts), [verifier-identity.test.ts](../../test/verifier-identity.test.ts), [adversarial-p2.test.ts](../../test/adversarial-p2.test.ts).
