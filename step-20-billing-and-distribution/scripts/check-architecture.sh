#!/usr/bin/env bash
# Checks the server's architecture rules (ARCHITECTURE.md) by searching the
# source. CI runs it on every push; run it yourself with
#   npm run check:architecture
#
# For each rule it searches for the thing the rule controls (a transaction, a
# tenant-prefixed name, a secret read, an import) and fails if it finds it
# outside the files the rule allows, printing the rule, the file and the line.
#
# It fails, never passes, when it can't do its job:
#   - a folder or an allowed file it relies on is missing (renamed or moved),
#   - grep itself fails (exit status 2: a bad pattern, an unreadable file),
#   - a rule's search finds nothing even in the files where the thing is
#     known to be (a "canary"), which means the pattern no longer matches
#     the code and the rule has silently stopped checking anything.
# Exit status: 0 all rules hold, 1 a rule is broken, 2 the check could not run.
#
# What it cannot catch (test/architecture.test.ts and the other tests cover
# some of these; the rest is review):
#   - Anything spelled differently from its pattern: an alias (const q = db.query;
#     q("begin")), a string built in pieces ("be" + "gin", "org" + ":"),
#     env["BETTER_" + "AUTH_SECRET"] or a destructured env ({ BETTER_AUTH_SECRET } = env).
#   - Code that reaches a module indirectly: a tool that imports an allowed
#     helper which itself breaks a rule is only caught at the helper.
#   - Lines it skips as comments (starting with // or *): code hidden after
#     a block comment's * on the same line is not checked.
#   - Behaviour at run time: that row-level security is on, that a query
#     filters by company, that a name helper is given the verified ids. Those
#     are proved by the tenancy, data-matrix and isolation tests.
#   - Rule 5 looks for id fields by name in src/tools/ and src/schemas/. A
#     tool schema defined somewhere else, or a field with another name, is
#     only caught by test/stateless.test.ts, which reads the real tools/list.
#     Its two allowed files (events.ts, reports.ts) are allowed whole.
#   - Files that aren't .ts or .tsx.

set -uo pipefail

cd "$(dirname "$0")/.." || { echo "ERROR: can't enter the step folder" >&2; exit 2; }

violations=0
errors=0

error() {
  echo "ERROR: $*" >&2
  errors=$((errors + 1))
}

# Folders and allowed files the rules rely on. A missing one is an error,
# not a pass: a rule about src/tools/ proves nothing if src/tools/ is gone.
for dir in src src/db src/tenant src/tools src/schemas src/state src/widgets src/skills widgets/src; do
  [ -d "$dir" ] || error "folder $dir is missing"
done
for file in src/db/tenant.ts src/db/router.ts src/db/client.ts src/tenant/names.ts src/settings/settings.ts src/playbook/playbook.ts \
  src/state/user-state-client.ts src/state/company-usage-client.ts src/secrets.ts src/schemas/events.ts src/schemas/reports.ts; do
  [ -f "$file" ] || error "file $file is missing"
done
if [ "$errors" -gt 0 ]; then
  echo "Architecture check could not run: $errors error(s)." >&2
  exit 2
fi

# search PATTERN PATH...: matching lines as file:line:text, comment lines
# dropped. Sets search_failed=1 if grep fails (status 2).
search_failed=0
search() {
  local pattern=$1
  shift
  local out status
  out=$(grep -rnE --include='*.ts' --include='*.tsx' -- "$pattern" "$@")
  status=$?
  if [ "$status" -gt 1 ]; then
    search_failed=1
    return 0
  fi
  # Drop comment lines: the text after "file:line:" starts with // or *.
  printf '%s\n' "$out" | grep -vE '^[^:]+:[0-9]+:[[:space:]]*(//|\*|/\*)' | grep -v '^$' || true
}

# rule NAME PATTERN "ALLOWED..." PATH...
# Fails for every match outside the allowed files (space-separated list,
# may be empty), and if the pattern finds nothing in the allowed files
# (the canary) when CANARY=1.
rule() {
  local name=$1 pattern=$2 allowed=$3
  shift 3
  search_failed=0
  local found
  found=$(search "$pattern" "$@")
  if [ "$search_failed" -ne 0 ]; then
    error "[$name] the search itself failed (grep status 2)"
    return
  fi

  local bad=0 seen_allowed=0 line file is_allowed a
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    file=${line%%:*}
    is_allowed=0
    for a in $allowed; do
      [ "$file" = "$a" ] && is_allowed=1
    done
    if [ "$is_allowed" -eq 1 ]; then
      seen_allowed=1
    else
      echo "FAIL [$name] $line"
      bad=1
    fi
  done <<< "$found"

  if [ "${CANARY:-1}" = 1 ] && [ "$seen_allowed" -eq 0 ]; then
    error "[$name] found nothing in its allowed files ($allowed): the pattern no longer matches the code"
  fi
  if [ "$bad" -eq 1 ]; then
    violations=$((violations + 1))
  else
    echo "ok   [$name]"
  fi
}

# forbid NAME PATTERN PATH...: the thing may not appear at all in PATH.
# Its canary is checked separately where one exists.
forbid() {
  local name=$1 pattern=$2
  shift 2
  CANARY=0 rule "$name" "$pattern" "" "$@"
}

# canary NAME PATTERN FILE: the pattern must match FILE, so a rule that
# forbids it elsewhere is known to still work.
canary() {
  local name=$1 pattern=$2 file=$3
  search_failed=0
  local found
  found=$(search "$pattern" "$file")
  if [ "$search_failed" -ne 0 ] || [ -z "$found" ]; then
    error "[$name] its pattern finds nothing in $file, where it should: the pattern no longer matches the code"
  fi
}

echo "Architecture check (ARCHITECTURE.md)"

# Rule 1: only the tenant module opens a transaction or sets the tenant.
rule "1a only src/db/tenant.ts and src/db/router.ts open a transaction" \
  "query[<(][^)]*[\"'\`]begin" \
  "src/db/tenant.ts src/db/router.ts" src
rule "1b only src/db/tenant.ts and src/db/router.ts set app.tenant_id" \
  "set_config\([[:space:]]*'app\.tenant_id'" \
  "src/db/tenant.ts src/db/router.ts" src

# Rule 2: tenant-prefixed names and Durable Object names.
rule "2a only src/tenant/names.ts builds org: and org_ names" \
  "[\"'\`]org[:_]" \
  "src/tenant/names.ts" src
rule "2b only src/settings/ and src/playbook/ touch the CONFIG_CACHE KV namespace" \
  "CONFIG_CACHE" \
  "src/settings/settings.ts src/playbook/playbook.ts" src
# ...and there, every KV call's key is tenantKey(...) or a variable named
# key, and every `const key =` in those files is set from tenantKey(.
name2b="2b every CONFIG_CACHE key comes from tenantKey"
search_failed=0
kvcalls=$(search "CONFIG_CACHE\.[a-zA-Z]+\(" src/settings/settings.ts src/playbook/playbook.ts)
keydefs=$(search "const key[[:space:]]*=" src/settings/settings.ts src/playbook/playbook.ts)
if [ "$search_failed" -ne 0 ] || [ -z "$kvcalls" ]; then
  error "[$name2b] found no CONFIG_CACHE call in its allowed files: the pattern no longer matches the code"
else
  bad2b=$( { printf '%s\n' "$kvcalls" | grep -vE 'CONFIG_CACHE\.[a-zA-Z]+\((key[,)]|tenantKey\()'; \
             printf '%s\n' "$keydefs" | grep -v '^$' | grep -v 'tenantKey('; } || true)
  if [ -n "$bad2b" ]; then
    printf '%s\n' "$bad2b" | sed "s|^|FAIL [$name2b] |"
    violations=$((violations + 1))
  else
    echo "ok   [$name2b]"
  fi
fi
rule "2c only src/state/user-state-client.ts and src/state/company-usage-client.ts get a Durable Object by name" \
  "\.(getByName|idFromName)\(" \
  "src/state/user-state-client.ts src/state/company-usage-client.ts" src
# ...and there, only with a name from the tenant helpers: every such line
# must call tenantObjectName(, userObjectName( or companyObjectName(.
name2c="2d Durable Object names come from tenantObjectName, userObjectName or companyObjectName"
search_failed=0
found2c=$(search "\.(getByName|idFromName)\(" src/state/user-state-client.ts src/state/company-usage-client.ts)
if [ "$search_failed" -ne 0 ] || [ -z "$found2c" ]; then
  error "[$name2c] found no getByName in its allowed files: the pattern no longer matches the code"
else
  bad2c=$(printf '%s\n' "$found2c" | grep -vE '(tenantObjectName|userObjectName|companyObjectName)\(' || true)
  if [ -n "$bad2c" ]; then
    printf '%s\n' "$bad2c" | sed "s|^|FAIL [$name2c] |"
    violations=$((violations + 1))
  else
    echo "ok   [$name2c]"
  fi
fi

# Rule 3: only src/secrets.ts reads a secret from env.
rule "3 only src/secrets.ts reads a secret from env" \
  "env\.[A-Z0-9_]*(SECRET|KEY|TOKEN|PASSWORD)" \
  "src/secrets.ts" src

# Rule 4: imports between folders.
rule "4a only src/db/client.ts imports the database driver (not just its types)" \
  "^import [^t][^;]*from [\"']pg[\"']|require\([\"']pg[\"']\)|import\([\"']pg[\"']\)" \
  "src/db/client.ts" src
forbid "4b tools, widgets and skills never import the database driver or connection" \
  "from [\"']pg[\"']|[\"'](\.\./)+db/client[\"']" \
  src/tools src/widgets src/skills widgets/src
canary "4b" "from [\"']pg[\"']" src/db/client.ts
forbid "4c widgets import from the server only src/schemas/ and src/reports/progress" \
  "from [\"'](\.\./)+src/([^sr]|s[^c]|r[^e]|reports/[^p])|cloudflare:workers" \
  widgets/src
canary "4c" "from [\"'](\.\./)+src/schemas/" widgets/src
forbid "4d src/db/, src/tenant/ and src/schemas/ never import src/tools/" \
  "from [\"'](\.\./)+tools/" \
  src/db src/tenant src/schemas
canary "4d" "from [\"'](\.\./)+tools/" src/observability

# Rule 5: no tool input has a company or user id field.
rule "5 no company or user id field in tool or schema files" \
  "^[[:space:]]*(orgId|userId|org_id|user_id|company_id|companyId|tenant_id|tenantId)[[:space:]]*:[[:space:]]*z\." \
  "src/schemas/events.ts src/schemas/reports.ts" src/tools src/schemas

echo
if [ "$errors" -gt 0 ]; then
  echo "Architecture check could not finish: $errors error(s), $violations rule(s) broken." >&2
  exit 2
fi
if [ "$violations" -gt 0 ]; then
  echo "Architecture check FAILED: $violations rule(s) broken. See ARCHITECTURE.md." >&2
  exit 1
fi
echo "Architecture check passed: every rule holds."
