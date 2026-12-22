# Changelog: learn-mcp-step-18

Every production release, newest first (`RELEASE.md`, section 1). Versions follow [semantic versioning](https://semver.org/), counted from the step 18 server.

## 1.0.0, unreleased (first CI release pending the verification gate)

For people using Stockroom in Claude or ChatGPT:

- Same 27 tools, 4 widgets (orders table, sales chart, order form, report progress) and 2 skills as step 17. No tool, field or widget was renamed or removed.
- New addresses: production `https://learn-mcp-step-18.fde-bootcamp-1-2.workers.dev/mcp` and staging `https://learn-mcp-step-18-staging.fde-bootcamp-1-2.workers.dev/mcp`. Connectors made for the step 17 address must be added again for these.

For the team:

- Dev (local), staging and production modes in `cloudflare.config.ts`, each with its own D1, KV, queues, Workflow, Durable Object and Hyperdrive on its own Neon branch.
- CI builds once per mode and deploys that build (`cf deploy --prebuilt`): staging on every push to `main`, then the eval gate, then production after a reviewer's approval.
- Database scripts take `--staging`.
- No database migration in this release (all databases at `0018_audit_log.sql`).

| Environment | Version ID | Date |
| --- | --- | --- |
| production, first deploy (local, with its secrets) | 20cf3db1 | 2026-12-21 |
| staging, first deploy (local, with its secrets) | d494c46e | 2026-12-20 |
