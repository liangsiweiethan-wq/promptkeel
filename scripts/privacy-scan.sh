#!/usr/bin/env bash
# Fail if the repository contains private data, credentials or local traces.
#
# Usage:
#   privacy-scan.sh            scan tracked and untracked working files
#   privacy-scan.sh --history  also check commit author identities
#
# Override the allowed commit identity for the history check with
# .privacy-allow (one address per line, git-ignored).
set -euo pipefail
cd "$(dirname "$0")/.."

check_history=0
[ "${1:-}" = "--history" ] && check_history=1

patterns=(
  '/Users/[A-Za-z0-9._-]+'
  '/home/[A-Za-z0-9._-]+'
  '[A-Za-z]:\\+Users\\+[A-Za-z0-9._-]+'
  'sk-[A-Za-z0-9]{20,}'
  'ghp_[A-Za-z0-9]{20,}'
  'github_pat_[A-Za-z0-9_]{20,}'
  'xox[abprs]-[A-Za-z0-9-]{10,}'
  'AIza[0-9A-Za-z_-]{35}'
  'AKIA[0-9A-Z]{16}'
  '-----BEGIN [A-Z ]*PRIVATE KEY-----'
  '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}'
  '[0-9]+\+[A-Za-z0-9_-]+@users\.noreply\.github\.com'
  'password[[:space:]]*[:=][[:space:]]*[^[:space:]]+'
  'Bearer[[:space:]]+[A-Za-z0-9._-]{20,}'
  'ds-[A-Za-z0-9]{20,}'
  '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
)

status=0
tmp="$(mktemp "${TMPDIR:-/tmp}/forge-privacy.XXXXXX")"
trap 'rm -f "$tmp"' EXIT

for p in "${patterns[@]}"; do
  if grep -RInE \
    --exclude-dir=.git \
    --exclude-dir=node_modules \
    --exclude-dir=.dsh-forge-state \
    --exclude-dir=.dsh-forge-kit-state \
    --exclude-dir=.dsh-forge-kit \
    --exclude-dir=.promptkeel-state \
    --exclude-dir=.promptkeel \
    --exclude-dir=.privacy-allow \
    --exclude=privacy-scan.sh \
    "$p" . >"$tmp" 2>/dev/null; then
    echo "privacy: matched pattern: $p"
    sed -n '1,5p' "$tmp"
    status=1
  fi
done

# Images ship in the npm package; fail if any of them carries text metadata.
if ! node -e '
const fs = require("fs");
const path = require("path");
const bad = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.png$/i.test(entry.name)) checkPng(full);
  }
}
function checkPng(file) {
  const buf = fs.readFileSync(file);
  let off = 8;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    if (type === "tEXt" || type === "iTXt" || type === "zTXt") bad.push(`${file}: ${type} chunk`);
    if (type === "eXIf") {
      const body = buf.toString("latin1", off + 8, off + 8 + len);
      if (/software|author|comment|parameters/i.test(body)) bad.push(`${file}: eXIf carries text`);
    }
    off += 12 + len;
    if (type === "IEND") break;
  }
}
walk(".");
if (bad.length) {
  console.error("privacy: image metadata:");
  for (const line of bad) console.error(line);
  process.exit(1);
}
' 2>&1; then
  status=1
fi

if [ "$check_history" -eq 1 ]; then
  allow=""
  [ -f .privacy-allow ] && allow="$(tr '\n' ' ' < .privacy-allow)"
  head_sha="$(git rev-parse HEAD)"
  seen_commits=0
  seen_bad=" "
  while IFS=$'\x1f' read -r -d '' sha parents cn ce ae subject; do
    [ -z "$sha" ] && continue
    # On pull_request, actions/checkout checks out GitHub's ephemeral test merge
    # commit (refs/pull/<n>/merge). Skip only that exact HEAD wrapper when both
    # parents exist locally so base and PR branch commits are still scanned.
    if [ "${GITHUB_EVENT_NAME:-}" = "pull_request" ] && [ "$sha" = "$head_sha" ]; then
      read -r p1 p2 extra <<<"$parents"
      if [[ "${p1:-}" =~ ^[0-9a-f]{40}$ && "${p2:-}" =~ ^[0-9a-f]{40}$ ]] \
        && [ -z "${extra:-}" ] \
        && [ "$cn" = "GitHub" ] && [ "$ce" = "noreply@github.com" ] \
        && [ "$subject" = "Merge ${p2} into ${p1}" ] \
        && git cat-file -e "${p1}^{commit}" 2>/dev/null \
        && git cat-file -e "${p2}^{commit}" 2>/dev/null; then
        continue
      fi
    fi
    seen_commits=$((seen_commits + 1))
    [ -z "$ae" ] && continue
    if [[ "$ae" == "forge@local" || "$ae" =~ ^([0-9]+\+)?liangsiweiethan-wq@users\.noreply\.github\.com$ ]]; then
      continue
    fi
    case " $allow " in
      *" $ae "*) continue ;;
    esac
    case "$seen_bad" in
      *" $ae "*) continue ;;
    esac
    seen_bad="${seen_bad}${ae} "
    echo "privacy: commit identity not allowed: $ae"
    echo "         rewrite history (git filter-repo) or list it in .privacy-allow"
    status=1
  done < <(git log -z --format='%H%x1f%P%x1f%cn%x1f%ce%x1f%ae%x1f%s')
  if [ "$seen_commits" -eq 0 ]; then
    echo "privacy: no commits scanned"
    status=1
  fi
fi

if [ "$status" -eq 0 ]; then echo "privacy: clean"; fi
exit "$status"
