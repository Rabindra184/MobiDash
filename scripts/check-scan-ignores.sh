#!/usr/bin/env bash
# Every accepted scanner finding must say why and until when (docs/security-supply-chain.md):
#   .trivyignore.yaml  each entry has id, statement and expired_at (YYYY-MM-DD)
#   deny.toml          each [advisories] ignore entry has a reason ending "(review YYYY-MM-DD)"
# Fails when one is missing or its date has passed, so a triage cannot quietly become permanent.
# Trivy itself stops honouring an expired entry; this names it instead of a bare finding.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
today="${SCAN_IGNORES_TODAY:-$(date -u +%Y-%m-%d)}"

python3 -I - "$root/.trivyignore.yaml" "$root/deny.toml" "$today" <<'EOF'
import re, sys

trivy_path, deny_path, today = sys.argv[1:4]
date = re.compile(r"^\d{4}-\d{2}-\d{2}$")
problems = []

# .trivyignore.yaml: a flat list of mappings; read line by line so no YAML library is needed.
entries, current, folding = [], None, False
for n, line in enumerate(open(trivy_path, encoding="utf-8"), 1):
    if folding and current is not None and re.match(r"^\s{6,}\S", line):
        # A folded or literal statement (>-, |): its text is on the indented lines below.
        current["statement"] = (current.get("statement", "") + " " + line.strip()).strip()
        continue
    folding = False
    stripped = line.split("#", 1)[0].rstrip()
    m = re.match(r"^\s*-\s+id:\s*(\S+)\s*$", stripped)
    if m:
        current = {"id": m.group(1), "line": n}
        entries.append(current)
        continue
    m = re.match(r"^\s+(statement|expired_at):\s*(.*)$", stripped)
    if m and current is not None:
        value = m.group(2).strip()
        if m.group(1) == "statement" and value in (">", ">-", "|", "|-"):
            folding = True
            value = ""
        current[m.group(1)] = value.strip("'\"")
for e in entries:
    where = f"{trivy_path}:{e['line']} {e['id']}"
    if not e.get("statement"):
        problems.append(f"{where}: no statement (why it is accepted)")
    exp = e.get("expired_at", "")
    if not date.match(exp):
        problems.append(f"{where}: expired_at missing or not YYYY-MM-DD")
    elif exp < today:
        problems.append(f"{where}: expired on {exp}; fix it or re-triage with a new date")

# deny.toml: one ignore entry per line, { id = "...", reason = "... (review YYYY-MM-DD)" }.
deny = open(deny_path, encoding="utf-8").read()
block = re.search(r"^ignore\s*=\s*\[(.*?)^\]", deny, re.S | re.M)
count = 0
if block:
    for m in re.finditer(r"\{[^}]*\}", block.group(1)):
        count += 1
        entry = m.group(0)
        ident = re.search(r'id\s*=\s*"([^"]+)"', entry)
        name = ident.group(1) if ident else entry
        review = re.search(r'reason\s*=\s*"[^"]*\(review (\d{4}-\d{2}-\d{2})\)"', entry)
        if not review:
            problems.append(f"{deny_path} {name}: reason must end with (review YYYY-MM-DD)")
        elif review.group(1) < today:
            problems.append(f"{deny_path} {name}: review date {review.group(1)} has passed")

for p in problems:
    print(p, file=sys.stderr)
if problems:
    sys.exit(1)
print(f"{len(entries)} Trivy and {count} cargo-deny triage entries, all current as of {today}")
EOF
