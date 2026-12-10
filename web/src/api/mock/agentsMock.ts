// Model-call transcripts and the transcript store on fake data: runs 4000 to 5011 finished, every fifth one failed after a retry;
// runs from 5100 run now, with the live events their Task Runner sent so far.
import type { Api } from "../client";
import type { AgentRunTranscript, RunTranscriptView, TranscriptEntry, TranscriptStoreStatus, TranscriptView } from "../types";
import { NOW } from "./fixtures";

const wait = <T>(v: T, ms = 60) => new Promise<T>((r) => setTimeout(() => r(structuredClone(v)), ms));
const MIN = 60_000;

const startedAt = (runId: number) => NOW - (5012 - runId) * 4 * MIN;

// Every finished run carries one transcript; a failed one has a first attempt too.
const transcriptsOf = (runId: number): AgentRunTranscript[] => {
  if (runId < 4000 || runId > 5011) return [];
  const createdAt = new Date(startedAt(runId) + 3 * MIN).toISOString();
  const one = (id: number, attempt: number, outcome: AgentRunTranscript["outcome"]): AgentRunTranscript => ({
    id, attempt, outcome, bytes: 38_400 + (runId % 7) * 9_100, rawBytes: 412_000 + (runId % 7) * 88_000, lines: 64 + (runId % 11), toolCount: 9 + (runId % 5), lastTool: "mcp__build__check", createdAt,
  });
  return runId % 5 === 0 ? [one(runId * 10, 0, "failed"), one(runId * 10 + 1, 1, "failed")] : [one(runId * 10, 0, "done")];
};

const TRANSCRIPT_ENTRIES = (startedAt: number): TranscriptEntry[] => {
  const t = (s: number) => new Date(startedAt + s * 1000).toISOString();
  const j = (v: unknown) => JSON.stringify(v, null, 2);
  return [
    { at: t(1), kind: "system", text: "Session started: claude-opus-4, 14 tools" },
    { at: t(3), kind: "text", text: "I'll start with the encoder the diff touches, then check whether the quality setting reaches it." },
    { at: t(4), kind: "thinking", text: "The diff touches the export path. Read the encoder first, then check whether the quality flag reaches it." },
    { at: t(5), kind: "tool", name: "Read", id: "t1", text: j({ file_path: "crates/export/src/webp.rs" }) },
    { at: t(6), kind: "result", id: "t1", text: "   1\tuse crate::Quality;\n   2\t\n   3\tpub fn encode(img: &Image, q: Quality) -> Vec<u8> {\n   4\t    let lossy = q.value() < 100;\n   5\t    webp::Encoder::new(img).encode(q.value() as f32)\n   6\t}" },
    { at: t(7), kind: "tool", name: "Grep", id: "t2", text: j({ pattern: "Quality::from", path: "crates" }) },
    { at: t(8), kind: "result", id: "t2", text: "crates/export/src/dialog.rs:88:    let q = Quality::from(self.slider);\ncrates/export/src/cli.rs:41:    let q = Quality::from(args.quality);" },
    { at: t(9), kind: "tool", name: "Agent", id: "t3", text: j({ description: "Find the encoder's tests", prompt: "List the tests of crates/export that cover WebP quality." }) },
    { at: t(10), kind: "tool", name: "Glob", id: "s1", text: j({ pattern: "crates/export/**/*test*.rs" }), sub: true, parent: "t3" },
    { at: t(11), kind: "result", id: "s1", text: "crates/export/src/webp/tests.rs", sub: true, parent: "t3" },
    { at: t(12), kind: "tool", name: "Read", id: "s2", text: j({ file_path: "crates/export/src/webp/tests.rs" }), sub: true, parent: "t3" },
    { at: t(13), kind: "result", id: "s2", text: "#[test]\nfn lossless_at_100() { /* ... */ }\n#[test]\nfn lossy_at_80() { /* ... */ }", sub: true, parent: "t3" },
    { at: t(13), kind: "text", text: "Two tests: lossless_at_100 and lossy_at_80.", sub: true, parent: "t3" },
    { at: t(14), kind: "result", id: "t3", text: "Two tests cover WebP quality: lossless_at_100 and lossy_at_80 in crates/export/src/webp/tests.rs." },
    { at: t(15), kind: "text", text: "The quality value reaches the encoder unchanged, but `lossy` is computed and never used: quality 100 still encodes lossy. Running the encoder's tests to confirm." },
    { at: t(18), kind: "tool", name: "mcp__build__check", id: "t4", text: j({ command: "cargo test -p export" }) },
    { at: t(141), kind: "result", id: "t4", text: "test webp::tests::lossy_at_80 ... ok\ntest webp::tests::lossless_at_100 ... FAILED\n\nfailures:\n    webp::tests::lossless_at_100\n\ntest result: FAILED. 11 passed; 1 failed", isError: true },
    { at: t(150), kind: "text", text: "Confirmed with the failing test: quality 100 must encode lossless (crates/export/src/webp.rs:4). Writing the review." },
    { at: t(152), kind: "final", text: "success, 6 turns\n\n{\"verdict\": \"request-changes\", \"reason\": \"Quality 100 must encode lossless (crates/export/src/webp.rs:4).\"}" },
  ];
};

let store: TranscriptStoreStatus = {
  active: { kind: "s3", source: "settings", dir: null, endpoint: "https://0123456789abcdef.r2.cloudflarestorage.com", bucket: "autocraft-transcripts", prefix: "prod/", accessKeyId: "a1b2c3d4e5f6" },
  saved: { kind: "s3", endpoint: "https://0123456789abcdef.r2.cloudflarestorage.com", bucket: "autocraft-transcripts", prefix: "prod/", accessKeyId: "a1b2c3d4e5f6", secretSet: true },
  environment: false,
  problem: null,
};
const LOCAL_DIR = "/data/transcripts";

export function createAgentsMock(): Pick<Api, "agents" | "transcriptStore"> {
  return {
    agents: {
      transcript(runId, id) {
        const t = transcriptsOf(runId).find((x) => x.id === id);
        if (!t) return Promise.reject(new Error(`run ${runId} has no transcript ${id}`));
        const v: TranscriptView = { runId, transcript: t, entries: TRANSCRIPT_ENTRIES(startedAt(runId)), omitted: 0 };
        return wait(v);
      },
      runTranscript(runId, after = 0) {
        const stored = transcriptsOf(runId).at(-1) ?? null;
        const running = runId >= 5100;
        const entries = after ? [] : TRANSCRIPT_ENTRIES(NOW - 3 * MIN).slice(0, -3);
        const v: RunTranscriptView = {
          runId, running, progress: running ? "Running cargo test -p png" : null, sendsLive: running ? true : null, storeOn: true, transcript: stored,
          live: stored || !running ? null : { from: after, cursor: 7, more: false, entries, events: after ? 0 : entries.length + 3, earlier: 0 },
        };
        return wait(v);
      },
    },
    transcriptStore: {
      status: () => wait(store),
      save(input) {
        if (input.kind === "local") store = { ...store, active: { kind: "local", source: "settings", dir: LOCAL_DIR, endpoint: null, bucket: null, prefix: "", accessKeyId: null }, saved: { kind: "local", endpoint: "", bucket: "", prefix: "", accessKeyId: "", secretSet: false } };
        else {
          if (!input.secretAccessKey && !store.saved?.secretSet) return Promise.reject(new Error("Enter the secret access key."));
          store = { ...store, active: { kind: "s3", source: "settings", dir: null, endpoint: input.endpoint, bucket: input.bucket, prefix: input.prefix, accessKeyId: input.accessKeyId }, saved: { kind: "s3", endpoint: input.endpoint, bucket: input.bucket, prefix: input.prefix, accessKeyId: input.accessKeyId, secretSet: true } };
        }
        return wait(store);
      },
      clear() {
        store = { ...store, saved: null, active: null };
        return wait(store);
      },
      test(input) {
        const kind = (input ?? store.active)?.kind;
        if (!kind) return wait({ ok: false, detail: "Transcripts are off: no store is configured." }, 300);
        return wait({ ok: true, detail: kind === "s3" ? `Wrote, read and deleted a probe object in ${input?.kind === "s3" ? input.bucket : store.active?.bucket}.` : `Wrote, read and deleted a probe file in ${LOCAL_DIR}.` }, 300);
      },
    },
  };
}
