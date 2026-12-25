# `test/` — Bun Test Suite Matrix

20 test suites executed via `bun test --timeout 30000` (CI runs both `ubuntu-latest` and `windows-latest`). Type declarations live in [bun-test.d.ts](bun-test.d.ts).

| Domain | Test files |
| --- | --- |
| Policy, shell defaults, security, models | [policy-and-security.test.ts](policy-and-security.test.ts), [shell-defaults.test.ts](shell-defaults.test.ts), [security-and-models.test.ts](security-and-models.test.ts) |
| Storage, locks, crash recovery | [db-and-recovery.test.ts](db-and-recovery.test.ts), [kill-grace.test.ts](kill-grace.test.ts) |
| Wake, monitor, verifier identity | [wake.test.ts](wake.test.ts), [monitor.test.ts](monitor.test.ts), [verifier-identity.test.ts](verifier-identity.test.ts) |
| Board server & UI contract | [board-server.test.ts](board-server.test.ts), [board-contract.test.ts](board-contract.test.ts) |
| RPC bridge & Desktop GUI | [rpc-bridge.test.ts](rpc-bridge.test.ts), [gui-bundle.test.ts](gui-bundle.test.ts), [gui-types.test.ts](gui-types.test.ts), [gui-dismissed.test.ts](gui-dismissed.test.ts) |
| Install & uninstall CLI/core | [install.test.ts](install.test.ts), [uninstall.test.ts](uninstall.test.ts) |
| Full plugin e2e & regressions | [plugin-e2e.test.ts](plugin-e2e.test.ts), [audit-regressions.test.ts](audit-regressions.test.ts), [adversarial-p0-p1.test.ts](adversarial-p0-p1.test.ts), [adversarial-p2.test.ts](adversarial-p2.test.ts) |

## Rules

- Always isolate filesystem state under `mkdtempSync(join(tmpdir(), "colony-..."))` and clean up in `finally`.
- Never write to the host's real `~/.config/opencode/` or `~/.opencode-colony/`.
