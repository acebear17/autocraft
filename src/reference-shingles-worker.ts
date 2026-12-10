// Worker thread that builds a reference folder's shingle file (src/reference-shingles.ts) for the reply lint
// (src/reference-lint.ts): reading thousands of pages from network storage and hashing them takes many seconds, which
// must not hold the job worker's event loop.
import { buildShingleFile } from "./reference-shingles.ts";
import { serveCalls } from "./thread-call.ts";

export type ShingleBuild = { dir: string; file: string };
export type ShingleBuilt = { pages: number; shingles: number };

serveCalls<ShingleBuild, ShingleBuilt>((q) => buildShingleFile(q.dir, q.file));
