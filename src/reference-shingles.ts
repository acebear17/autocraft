// The shingle hashes of a reference folder and the file that stores them. The words and hash code moved here unchanged
// from src/reference-lint.ts so that the worker thread that builds the file (src/reference-shingles-worker.ts) loads only
// this module, not the agent and model stack the lint imports. Node built-ins only.
//
// The file: the 8-byte magic, then little-endian u32 format version, u32 stamp length and u32 hash count, 4 bytes of zero,
// the folder stamp (UTF-8) padded with zeros to a multiple of 8, then the sorted hashes as little-endian float64.
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { endianness } from "node:os";
import { basename, dirname, join } from "node:path";

/** Letters of other scripts that read as Latin ones; a quote written with them compares as the Latin text. */
const LOOKALIKE: Record<string, string> = {
  а: "a", в: "b", е: "e", ё: "e", к: "k", м: "m", н: "h", о: "o", р: "p", с: "c", т: "t", у: "y", х: "x", і: "i", ї: "i", ј: "j", ѕ: "s", ԁ: "d", ԛ: "q", ԝ: "w", ɡ: "g", ı: "i",
  α: "a", β: "b", ε: "e", η: "n", ι: "i", κ: "k", ν: "v", ο: "o", ρ: "p", τ: "t", υ: "u", χ: "x", ω: "w",
};

/**
 * Words as the overlap checks compare them: lower case, compatibility forms folded (NFKD), no format characters (a
 * zero-width space), accents or look-alike letters of other scripts, and a word split by a hyphen, dot or underscore
 * joined again. Both the posted text and the source go through it, so a changed character does not hide a quote.
 */
export function words(s: string): string[] {
  const t = s.normalize("NFKD").replace(/[\p{Cf}\p{M}]/gu, "").toLowerCase()
    .replace(/[^\x00-\x7f]/g, (c) => LOOKALIKE[c] ?? c)
    .replace(/(?<=[\p{L}\p{N}])[-‐-―_.'’·]+(?=[\p{L}\p{N}])/gu, "");
  return t.match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Words per shingle: the unit the overlap checks compare. */
export const SHINGLE_WORDS = 5;

/** A 52-bit hash of a shingle: a false match needs a collision among a few million entries, about 1 in 10^9 per shingle. */
export function windowHash(w: string[], at: number): number {
  let h1 = 0x811c9dc5, h2 = 0x1b873593;
  for (let i = at; i < at + SHINGLE_WORDS; i++) {
    const x = w[i]!;
    for (let k = 0; k < x.length; k++) {
      const c = x.charCodeAt(k);
      h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
      h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
      h2 ^= h2 >>> 13;
    }
    h1 = Math.imul(h1 ^ 32, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ 32, 0x85ebca6b) >>> 0;
  }
  return (h1 & 0xfffff) * 4294967296 + h2;
}

/** Sorted shingle hashes of source texts. */
export function shingleSet(texts: readonly string[]): Float64Array {
  let all = new Float64Array(1024), n = 0;
  for (const t of texts) {
    const w = words(t);
    for (let i = 0; i + SHINGLE_WORDS <= w.length; i++) {
      if (n === all.length) { const g = new Float64Array(all.length * 2); g.set(all); all = g; }
      all[n++] = windowHash(w, i);
    }
  }
  return all.slice(0, n).sort();
}

export function has(sorted: Float64Array, x: number): boolean {
  let lo = 0, hi = sorted.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1, v = sorted[mid]!;
    if (v === x) return true;
    if (v < x) lo = mid + 1; else hi = mid - 1;
  }
  return false;
}

const MAGIC = "acshingl";
/** Raised whenever words(), windowHash() or the file layout changes: a file of another version is rebuilt. */
export const SHINGLE_FORMAT = 1;
const HEADER = 24;
/** The hashes are stored in the host's own order, which is little-endian on every host AutoCraft runs on. */
const LITTLE = endianness() === "LE";

/**
 * The stamp of a reference folder, from one stat of the folder itself: an import renames a new folder into place, which
 * changes its inode. A page edited in place without an import does not change it.
 */
export const stampOfStat = (st: { ino: number; mtimeMs: number }): string => `${st.ino}:${st.mtimeMs}`;
export const folderStamp = (dir: string): string => stampOfStat(statSync(dir));

function textFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...textFiles(p));
    else if (e.isFile() && /\.(txt|md)$/.test(e.name)) out.push(p);
  }
  return out;
}

/** The file's bytes for these hashes of a folder with this stamp. */
export function encodeShingles(stamp: string, hashes: Float64Array): Buffer {
  if (!LITTLE) throw new Error("the reference shingle file needs a little-endian host");
  const s = Buffer.from(stamp, "utf8"), at = HEADER + Math.ceil(s.length / 8) * 8;
  const out = Buffer.alloc(at + hashes.byteLength);
  out.write(MAGIC, 0, "latin1");
  out.writeUInt32LE(SHINGLE_FORMAT, 8);
  out.writeUInt32LE(s.length, 12);
  out.writeUInt32LE(hashes.length, 16);
  s.copy(out, HEADER);
  Buffer.from(hashes.buffer, hashes.byteOffset, hashes.byteLength).copy(out, at);
  return out;
}

/**
 * The folder stamp and hashes of a shingle file when it is whole and of this format; else null (bad magic, another
 * format version, truncated or too long). A view of `buf` when the hashes are 8-byte aligned in it, else a copy: no
 * per-hash work either way.
 */
export function readShingleFile(buf: Buffer): { stamp: string; hashes: Float64Array } | null {
  if (!LITTLE || buf.length < HEADER || buf.toString("latin1", 0, 8) !== MAGIC || buf.readUInt32LE(8) !== SHINGLE_FORMAT) return null;
  const len = buf.readUInt32LE(12), count = buf.readUInt32LE(16), at = HEADER + Math.ceil(len / 8) * 8;
  if (buf.length !== at + count * 8) return null;
  const stamp = buf.toString("utf8", HEADER, HEADER + len);
  const start = buf.byteOffset + at;
  if (start % 8 === 0) return { stamp, hashes: new Float64Array(buf.buffer, start, count) };
  const out = new Float64Array(count);
  new Uint8Array(out.buffer).set(buf.subarray(at));
  return { stamp, hashes: out };
}


/** A temporary file this old is left by a build that was terminated or killed (a build runs for 15 minutes at most). */
const STALE_TEMP_MS = 60 * 60_000;

/** Removes the temporary files of earlier builds of `file` that never reached their rename; best effort. */
function removeStaleTemps(file: string): void {
  const prefix = `${basename(file)}.tmp-`;
  try {
    for (const name of readdirSync(dirname(file))) {
      if (!name.startsWith(prefix)) continue;
      const p = join(dirname(file), name);
      try {
        if (Date.now() - statSync(p).mtimeMs > STALE_TEMP_MS) rmSync(p, { force: true });
      } catch { /* gone or not ours to remove: the next build tries again */ }
    }
  } catch { /* the folder cannot be listed: the write below reports it */ }
}

/**
 * Builds the shingle file of a reference folder: the stamp is taken before any page is read, so a folder replaced during
 * the build leaves a file that reads as stale. Written to a temporary file and renamed into place, so a reader sees the
 * old file or the new one whole. Synchronous: run it in the import command or a worker thread, never on a busy event loop.
 */
export function buildShingleFile(dir: string, file: string): { pages: number; shingles: number } {
  const stamp = folderStamp(dir);
  const pages = textFiles(dir);
  const hashes = shingleSet(pages.map((f) => readFileSync(f, "utf8")));
  mkdirSync(dirname(file), { recursive: true });
  removeStaleTemps(file);
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    writeFileSync(tmp, encodeShingles(stamp, hashes));
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return { pages: pages.length, shingles: hashes.length };
}
