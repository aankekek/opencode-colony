# Security Policy

## Supported versions

| Version | Supported |
| --- | --- |
| 0.1.x | ✅ |
| < 0.1.0 | ❌ |

## Reporting a vulnerability

Please report suspected vulnerabilities privately — **do not open a public issue**.

- **GitHub Private Vulnerability Reporting:** use the repository's **Security → Report a vulnerability** flow (https://github.com/aankekek/opencode-colony/security/advisories/new).
- Include: affected version/commit, steps to reproduce, and the impact you observed.

You can expect an acknowledgment within 72 hours. Fixes are released as patch versions with a `CHANGELOG.md` entry; credit is given by name/handle unless you prefer otherwise.

## Scope notes

opencode-colony runs locally inside OpenCode Desktop:

- The Colony Board binds to `127.0.0.1` only, with `Host`/`Origin` validation, an `HttpOnly; SameSite=Strict` token cookie, CSP headers, and an extension allowlist for static assets.
- Shell execution is **not** path-contained. `overrideShellAllow: true` / the Turbo toggle intentionally widen shell permissions for trusted workspaces — treat enabling them as a security decision (use a container or VM for hard containment).
- Runtime data (`~/.opencode-colony/`) stays on your machine; nothing is sent to a remote colony service by the plugin itself.
