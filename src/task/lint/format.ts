/**
 * The formatter step. /src is a writable overlay inside the step, so the formatted copy is made beside an untouched
 * copy and the unified diff of the two goes to /out. No artifact means nothing to format.
 */
/** Where the build image keeps its Rust toolchain. */
export const IMAGE_CARGO = "/usr/local/cargo";
export const IMAGE_RUSTUP = "/usr/local/rustup";
export const FORMAT_SCRIPT = [
  // `set -f`: the file list is never glob-expanded.
  "set -e", "set -f", "mkdir -p /tmp/w", "cp -a /src /tmp/w/a", "cp -a /src /tmp/w/b", "cd /tmp/w",
  // The PR controls `.cargo/config.toml` (aliases) and `rust-toolchain.toml`: the image's rustfmt runs on the named files
  // directly, by absolute path, from outside the checkout, under an empty environment with the toolchain paths fixed.
  // rustfmt run on a file parses and formats it as its crate's edition, like `cargo fmt`: the nearest Cargo.toml's
  // `edition`, the workspace's for `edition.workspace = true`, 2015 (Cargo's default) when none is set.
  'files="$*"',
  `ed() { sed -n 's/^[[:space:]]*edition[[:space:]]*=[[:space:]]*"\\([0-9]*\\)".*/\\1/p' "$1" | head -n 1; }`,
  'edition_of() { d=$(dirname "b/$1"); while :; do if [ -f "$d/Cargo.toml" ]; then e=$(ed "$d/Cargo.toml"); if [ -n "$e" ]; then echo "$e"; return; fi; if grep -q "^[[:space:]]*edition[.[:space:]]*\\(workspace\\|=[[:space:]]*{\\)" "$d/Cargo.toml"; then e=$(ed b/Cargo.toml); echo "${e:-2015}"; return; fi; if grep -q "^[[:space:]]*\\[package\\]" "$d/Cargo.toml"; then echo 2015; return; fi; fi; [ "$d" = b ] && break; d=$(dirname "$d"); done; echo 2015; }',
  // A named path that is a symlink or resolves outside the checkout is refused, so rustfmt never writes through a link.
  // A file rustfmt cannot parse is listed in fmt-err.txt (an `@@ path` line, then rustfmt's output) and the run goes on.
  ": > /tmp/w/fmt-err.txt",
  `for f in $files; do r=$(realpath -- "b/$f" 2>/dev/null || true); case "$r" in /tmp/w/b/*) ;; *) printf '%s\\n' "@@ $f" "refused: the path is a symlink or leaves the checkout" >> /tmp/w/fmt-err.txt; continue;; esac; if ! o=$(env -i PATH=${IMAGE_CARGO}/bin:/usr/bin:/bin HOME=/tmp RUSTUP_HOME=${IMAGE_RUSTUP} CARGO_HOME=${IMAGE_CARGO} ${IMAGE_CARGO}/bin/rustfmt --edition "$(edition_of "$f")" "b/$f" 2>&1); then printf '%s\\n' "@@ $f" "$o" >> /tmp/w/fmt-err.txt; fi; done`,
  "if [ -s /tmp/w/fmt-err.txt ]; then cp /tmp/w/fmt-err.txt /out/fmt-err.txt; fi",
  ": > /tmp/w/format.txt",
  'for f in $files; do if ! cmp -s "a/$f" "b/$f"; then echo "diff -uN a/$f b/$f" >> /tmp/w/format.txt; diff -uN "a/$f" "b/$f" >> /tmp/w/format.txt || true; fi; done',
  "if [ -s /tmp/w/format.txt ]; then cp /tmp/w/format.txt /out/format.txt; fi",
].join("; ");
export const FORMAT_ARTIFACT = "format.txt";

/** The formatter's `diff -ruN a b` output as a git-format diff, which validatePatch and `git apply` read. */
export function gitFormatDiff(text: string): string {
  return text.split("\n").map((l) => {
    const m = /^diff .* a\/(\S+) b\/(\S+)$/.exec(l);
    if (m) return `diff --git a/${m[1]} b/${m[2]}`;
    return l.startsWith("--- ") || l.startsWith("+++ ") ? l.replace(/\t.*$/, "") : l;
  }).join("\n");
}
