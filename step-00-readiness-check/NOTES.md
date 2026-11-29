# Step 00: Readiness check results

My results for the seven checks in [README.md](./README.md), recorded on 28 November 2026.

## Tool versions

| Tool | Version |
| --- | --- |
| Node.js | v26.13.1 |
| npm | 11.20.0 |
| git | 2.56.0.windows.4 |
| Wrangler (`npx wrangler`) | 4.169.0 |

All four print a version, and Node.js is later than version 24, so check 2's version test passes.

> One note for later steps: in PowerShell, `npm` and `npx` were blocked by the script execution policy (`npm.ps1 cannot be loaded because running scripts is disabled`). Running `npm.cmd` and `npx.cmd` works, as does `Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned`.

## The seven checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Partly | Nothing extra. Fork and clone are done; the commit, tag and push of this file are still to come in GitHub Desktop, which is the rest of the test. |
| 2. The terminal | Yes | Nothing extra. |
| 3. Reading TypeScript | Yes | Nothing extra, I already knew it. |
| 4. HTTP, JSON and APIs | Yes | Nothing extra. |
| 5. SQL basics | Yes | Nothing extra. |
| 6. Keeping secrets safe | Yes | Nothing extra. |
| 7. Working with Claude in a Claude project | Yes | Nothing extra. |
