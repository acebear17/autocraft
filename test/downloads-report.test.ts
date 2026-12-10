import assert from "node:assert/strict";
import { test } from "node:test";
import { imagePulls, pollReleases, type GhRelease, type RepoReleases } from "../src/downloads/poll.ts";
import { downloadsReport } from "../src/downloads/report.ts";
import { connectDb, type Db } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

const T0 = Date.parse("2026-11-01T10:20:00Z");
const H = 3600_000;
const D = 24 * H;

const asset = (id: number, name: string, n: number) => ({ id, name, download_count: n });
const release = (id: number, tag: string, published: string, assets: ReturnType<typeof asset>[]): GhRelease =>
  ({ id, tag_name: tag, name: `PhotoCraft ${tag}`, draft: false, prerelease: false, published_at: published, assets });
const setup = async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "photocraft", visibility: "public" });
  await db.run(db.k.insertInto("tracked_repos").values({ name: "photocraft" }).onConflict((oc) => oc.doNothing()));
  let data: RepoReleases = { stars: 10, releases: [] };
  const poll = (now: number) => pollReleases(db, async (_o, repo) => (repo === "photocraft" ? data : { stars: 0, releases: [] }), now, (l) => { if (!l.includes("repos read")) throw new Error(l); });
  return { db, poll, set: (d: RepoReleases) => { data = d; } };
};
const dl = async (db: Db, range: Parameters<typeof downloadsReport>[2], now: number) => await downloadsReport(db, ["photocraft"], range, null, now);

test("the first poll is a baseline, later increases and new assets are recorded, and old hour buckets fold into days", async () => {
  const { db, poll, set } = await setup();
  const r1 = release(1, "v1.0.0", "2026-10-01T00:00:00Z", [asset(11, "photocraft-1.0.0-windows-x64.msi", 100), asset(12, "photocraft-1.0.0-linux-x86_64.deb", 50), asset(13, "SHA256SUMS.txt", 9)]);
  set({ stars: 10, releases: [r1] });
  await poll(T0);
  let r = await dl(db, "all", T0);
  assert.equal(r.totals.downloads, 150, "the running counts are the all-time total; checksums are not counted");
  assert.equal((await dl(db, "today", T0 + H)).totals.downloads, 0, "the baseline records no increase");
  assert.equal(r.historyFrom, "2026-11-01T10:20:00Z");

  // Two hours later: 7 more of one asset, and a new release whose whole count is new.
  r1.assets[0]!.download_count = 107;
  const r2 = release(2, "v1.1.0", "2026-11-01T11:00:00Z", [asset(21, "photocraft-1.1.0-windows-x64.msi", 4), asset(22, "photocraft-1.1.0-macos-universal.dmg", 3)]);
  set({ stars: 12, releases: [r1, r2] });
  const t1 = T0 + 2 * H;
  await poll(t1);
  r = await dl(db, "today", t1);
  assert.equal(r.totals.downloads, 14);
  assert.equal(r.totals.stars, 2);
  assert.deepEqual(r.platforms.map((b) => [b.key, b.count]), [["windows", 11], ["macos", 3]]);
  assert.deepEqual(r.versions.map((b) => [b.label, b.count]), [["PhotoCraft v1.1.0", 7], ["PhotoCraft v1.0.0", 7]]);
  assert.equal((await dl(db, "today", t1)).versions.length, 2);
  assert.equal((await dl(db, "1h", t1)).totals.downloads, 14, "the current hour holds both increases");
  assert.equal((await dl(db, "1h", t1 + 3 * H)).totals.downloads, 0);
  assert.equal((await dl(db, "all", t1)).totals.downloads, 164);

  // Same count again records nothing; a drop (asset replaced) does not go negative.
  r1.assets[1]!.download_count = 40;
  await poll(t1 + 20 * 60_000);
  assert.equal((await dl(db, "today", t1 + 20 * 60_000)).totals.downloads, 14);

  // 20 days later the hour buckets of day one are day buckets; the day totals stay.
  const late = T0 + 20 * D;
  await poll(late);
  assert.equal((await db.get(db.k.selectFrom("download_deltas").select((eb) => eb.fn.countAll<number>().as("n")).where("span", "=", "h")))!.n, 0);
  assert.equal((await db.get(db.k.selectFrom("download_deltas").select((eb) => eb.fn.countAll<number>().as("n")).where("span", "=", "d")))!.n, 3);
  assert.equal((await dl(db, "30d", late)).totals.downloads, 14);
  assert.equal((await dl(db, "7d", late)).totals.downloads, 0);
});

test("range sums count issues, merged PRs and release health from the mirror", async () => {
  const { db, poll, set } = await setup();
  const now = Date.parse("2026-11-09T12:00:00Z");
  const a = release(1, "v1.0.0", "2026-10-01T00:00:00Z", [asset(11, "photocraft-1.0.0-linux-x86_64.deb", 0)]);
  set({ stars: 5, releases: [a] });
  await poll(now - 9 * H);
  const b = release(2, "v1.1.0", "2026-11-08T00:00:00Z", [asset(21, "photocraft-1.1.0-linux-x86_64.deb", 2000)]);
  set({ stars: 5, releases: [a, b] });
  await poll(now - 5 * H);
  const ins = (number: number, kind: string, state: string, created_at: string, closed_at: string | null, merged_at: string | null) =>
    db.run(db.k.insertInto("items").values({ repo: "photocraft", number, kind, state, title: "t", author: "u", created_at, closed_at, merged_at }));
  await ins(1, "issue", "OPEN", "2026-11-05T00:00:00Z", null, null);   // while v1.0.0 was newest
  await ins(2, "issue", "CLOSED", "2026-11-08T05:00:00Z", "2026-11-09T01:00:00Z", null);   // while v1.1.0 was newest
  await ins(3, "issue", "OPEN", "2026-11-09T02:00:00Z", null, null);
  await ins(4, "pr", "MERGED", "2026-11-09T00:00:00Z", "2026-11-09T03:00:00Z", "2026-11-09T03:00:00Z");
  const t = await dl(db, "today", now);
  assert.deepEqual([t.totals.downloads, t.totals.issuesOpened, t.totals.issuesClosed, t.totals.prsMerged], [2000, 1, 1, 1]);
  assert.equal(t.totals.issuesPer1k, 0.5);
  const all = await dl(db, "all", now);
  assert.equal(all.totals.issuesOpened, 3);
  const [newer, older] = all.releases;
  assert.deepEqual([newer!.tag, newer!.latest, newer!.issues, newer!.per1k], ["v1.1.0", true, 2, 1]);
  assert.deepEqual([older!.tag, older!.latest, older!.issues, older!.per1k], ["v1.0.0", false, 1, null]);
  assert.equal((await downloadsReport(db, [], "all", null, now)).totals.downloads, 0, "repos the requester cannot see are left out");
});

test("an asset GitHub stops listing keeps its history and resumes from its stored count when it returns", async () => {
  const { db, poll, set } = await setup();
  const a = asset(11, "photocraft-1.0.0-windows-x64.msi", 100);
  const r1 = release(1, "v1.0.0", "2026-10-01T00:00:00Z", [a]);
  set({ stars: 1, releases: [r1] });
  await poll(T0);
  a.download_count = 110;
  await poll(T0 + H);
  r1.assets = [];
  await poll(T0 + 2 * H);
  assert.equal((await dl(db, "all", T0 + 2 * H)).totals.downloads, 0, "all matches what GitHub lists");
  assert.equal((await dl(db, "today", T0 + 2 * H)).totals.downloads, 10, "ranges keep the history of a gone asset");
  r1.assets = [{ ...a, download_count: 115 }];
  await poll(T0 + 3 * H);
  assert.equal((await dl(db, "all", T0 + 3 * H)).totals.downloads, 115);
  assert.equal((await dl(db, "today", T0 + 3 * H)).totals.downloads, 15, "only the increase since the stored count is added");
  assert.equal((await db.get(db.k.selectFrom("release_assets").select("gone_at").where("asset_id", "=", 11)))!.gone_at, null);
});

test("a poll with no new counts does not move the settings topic the planner listens to", async () => {
  const { db, poll, set } = await setup();
  set({ stars: 1, releases: [release(1, "v1.0.0", "2026-10-01T00:00:00Z", [asset(11, "photocraft-1.0.0-windows-x64.msi", 5)])] });
  await poll(T0);
  const before = await db.seqs();
  await poll(T0 + 20 * 60_000);
  const after = await db.seqs();
  assert.equal(after.settings, before.settings);
  assert.equal(after.steps, before.steps);
});

test("nightly pre-releases are counted apart from releases and do not rename the app", async () => {
  const { db, poll, set } = await setup();
  const stable = release(1, "v1.0.0", "2026-10-01T00:00:00Z", [asset(11, "photocraft-1.0.0-linux-x86_64.deb", 500)]);
  const nightly: GhRelease = { id: 2, tag_name: "v1.0.1-nightly.20261101.1", name: "photocraft Nightly v1.0.1-nightly.20261101.1", draft: false, prerelease: true,
    published_at: "2026-11-01T09:00:00Z", assets: [asset(21, "photocraft-1.0.1-nightly.20261101.1-linux-x86_64.deb", 90), asset(22, "NIGHTLY.json", 3000)] };
  set({ stars: 1, releases: [nightly, stable] });
  await poll(T0);
  nightly.assets[0]!.download_count = 130;
  stable.assets[0]!.download_count = 504;
  await poll(T0 + H);
  for (const range of ["all", "today"] as const) {
    const r = await dl(db, range, T0 + H);
    const [rel, pre] = range === "all" ? [504, 130] : [4, 40];
    assert.deepEqual([r.totals.downloads, r.totals.nightlyDownloads], [rel, pre], range);
    assert.deepEqual(r.byApp.map((a) => [a.name, a.downloads, a.nightly]), [["PhotoCraft", rel, pre]], range);
    assert.equal(r.platforms.reduce((s, b) => s + b.count, 0), rel, range);
    assert.deepEqual(r.versions.map((b) => b.label), ["PhotoCraft v1.0.0"], range);
    assert.deepEqual(r.releases.map((x) => [x.tag, x.latest]), [["v1.0.0", true]], range);
  }
});

test("container image pulls count as Linux Flatpak downloads of the newest release and keep their count when a read fails", async () => {
  const { db, poll, set } = await setup();
  const r1 = release(1, "v1.0.0", "2026-10-01T00:00:00Z", [asset(11, "photocraft-1.0.0-linux-x86_64.deb", 100)]);
  const images = (ghcr: number | null, hub: number | null): RepoReleases["images"] =>
    [{ registry: "ghcr", image: "ghcr.io/storytold/photocraft", pulls: ghcr }, { registry: "dockerhub", image: "docker.io/storytold/photocraft", pulls: hub }];
  set({ stars: 1, releases: [r1], images: images(3000, 200) });
  await poll(T0);
  assert.equal((await dl(db, "all", T0)).totals.downloads, 3300);
  set({ stars: 1, releases: [r1], images: images(3010, null) });
  await poll(T0 + H);
  for (const range of ["all", "today"] as const) {
    const r = await dl(db, range, T0 + H);
    const n = range === "all" ? 3310 : 10;
    assert.equal(r.totals.downloads, n, range);
    assert.deepEqual(r.formats.map((b) => b.key), range === "all" ? ["flatpak", "deb"] : ["flatpak"], range);
    assert.deepEqual(r.platforms.map((b) => [b.key, b.count]), [["linux", n]], range);
    assert.deepEqual(r.releases.map((x) => [x.tag, x.downloads]), [["v1.0.0", n]], range);
  }
});

test("an image whose registry read failed for longer than STALE_MS starts a new baseline while the repo stays read", async () => {
  const { db, poll, set } = await setup();
  const r1 = release(1, "v1.0.0", "2026-10-01T00:00:00Z", [asset(11, "photocraft-1.0.0-linux-x86_64.deb", 100)]);
  const images = (ghcr: number, hub: number | null): RepoReleases["images"] =>
    [{ registry: "ghcr", image: "ghcr.io/storytold/photocraft", pulls: ghcr }, { registry: "dockerhub", image: "docker.io/storytold/photocraft", pulls: hub }];
  set({ stars: 1, releases: [r1], images: images(3000, 200) });
  await poll(T0);
  // Docker Hub fails for 8 hours, read every 2 hours, so the repo itself is never stale.
  let t = T0;
  for (let i = 1; i <= 4; i++) {
    t = T0 + i * 2 * H;
    set({ stars: 1, releases: [r1], images: images(3000 + i, null) });
    await poll(t);
  }
  t += 2 * H;
  set({ stars: 1, releases: [r1], images: images(3010, 9000) });
  await poll(t);
  const recovered = await dl(db, "1h", t);
  assert.ok(recovered.totals.downloads > 0, "the image read throughout still records its increase");
  assert.ok(recovered.totals.downloads < 9000 - 200, "the outage's pulls do not land in one hour");
  t += 2 * H;
  set({ stars: 1, releases: [r1], images: images(3010, 9005) });
  await poll(t);
  const next = (await dl(db, "1h", t)).totals.downloads;
  assert.ok(next > 0 && next < 9000 - 200, "the next read records the small rise from the new baseline");
});

test("image pulls are read from the GHCR package page and the Docker Hub API, and a failed read is null", async () => {
  const page = '<span class="d-block color-fg-muted text-small tmp-mb-1">Total downloads</span>\n            <h3 title="3010">3.01K</h3>';
  const get = (async (url: string) => url.startsWith("https://github.com/") ? new Response(page) : new Response("{}", { status: 404 })) as typeof fetch;
  assert.deepEqual((await imagePulls("storytold", "PhotoCraft", get)).map((i) => [i.image, i.pulls]), [["ghcr.io/storytold/photocraft", 3010], ["docker.io/storytold/photocraft", null]]);
  const hub = (async (url: string) => url.startsWith("https://hub.docker.com/") ? Response.json({ pull_count: 255 }) : Promise.reject(new Error("down"))) as typeof fetch;
  assert.deepEqual((await imagePulls("storytold", "photocraft", hub)).map((i) => i.pulls), [null, 255]);
});

test("image pulls stay with the release that was newest when they were read", async () => {
  const { db, poll, set } = await setup();
  const r1 = release(1, "v1.0.0", "2026-10-01T00:00:00Z", [asset(11, "photocraft-1.0.0-linux-x86_64.deb", 100)]);
  const images = (ghcr: number): RepoReleases["images"] => [{ registry: "ghcr", image: "ghcr.io/storytold/photocraft", pulls: ghcr }];
  set({ stars: 1, releases: [r1], images: images(5000) });
  await poll(T0);
  set({ stars: 1, releases: [r1], images: images(5100) });
  await poll(T0 + H);
  const r2 = release(2, "v1.1.0", "2026-11-01T11:30:00Z", [asset(21, "photocraft-1.1.0-linux-x86_64.deb", 0)]);
  set({ stars: 1, releases: [r1, r2], images: images(5150) });
  const t = T0 + 2 * H;
  await poll(t);
  const all = await dl(db, "all", t);
  const version = (tag: string) => all.versions.find((b) => b.label === `PhotoCraft ${tag}`)?.count ?? 0;
  assert.ok(version("v1.0.0") > version("v1.1.0"), "the older release keeps the pulls read while it was newest");
  assert.equal(version("v1.1.0"), 5150 - 5100, "the newer release counts only the pulls since it appeared");
  assert.equal(all.totals.downloads, 100 + 5150, "the image's rows add up to its running count");
  const today = await dl(db, "today", t);
  assert.deepEqual(today.releases.map((x) => [x.tag, x.downloads]), [["v1.1.0", 5150 - 5100], ["v1.0.0", 5100 - 5000]]);
});

test("a nightly-only app's image pulls stay nightly once a full release appears", async () => {
  const { db, poll, set } = await setup();
  const nightly: GhRelease = { id: 2, tag_name: "v1.0.1-nightly.20261101.1", name: "photocraft Nightly v1.0.1-nightly.20261101.1", draft: false, prerelease: true,
    published_at: "2026-11-01T09:00:00Z", assets: [asset(21, "photocraft-1.0.1-nightly.20261101.1-linux-x86_64.deb", 0)] };
  const images = (ghcr: number): RepoReleases["images"] => [{ registry: "ghcr", image: "ghcr.io/storytold/photocraft", pulls: ghcr }];
  set({ stars: 1, releases: [nightly], images: images(1000) });
  await poll(T0);
  set({ stars: 1, releases: [nightly], images: images(1100) });
  await poll(T0 + H);
  const today = async (t: number) => { const r = await dl(db, "today", t); return [r.totals.downloads, r.totals.nightlyDownloads]; };
  assert.deepEqual(await today(T0 + H), [0, 100]);
  const stable = release(3, "v1.0.1", "2026-11-01T11:40:00Z", [asset(31, "photocraft-1.0.1-linux-x86_64.deb", 0)]);
  set({ stars: 1, releases: [stable, nightly], images: images(1100) });
  await poll(T0 + 2 * H);
  assert.deepEqual(await today(T0 + 2 * H), [0, 100], "a full release does not take the nightly pulls");
  set({ stars: 1, releases: [stable, nightly], images: images(1130) });
  await poll(T0 + 3 * H);
  assert.deepEqual(await today(T0 + 3 * H), [30, 100], "pulls read after the full release appeared count as its downloads");
  const all = await dl(db, "all", T0 + 3 * H);
  assert.deepEqual([all.totals.downloads, all.totals.nightlyDownloads], [30, 1100]);
});

test("image pulls of a release that is no longer a full release move to the newest one, and earlier rows return after a poll that lists none", async () => {
  const r1 = release(1, "v1.0.0", "2026-10-01T00:00:00Z", [asset(11, "photocraft-1.0.0-linux-x86_64.deb", 0)]);
  const r2 = release(2, "v1.1.0", "2026-11-01T10:30:00Z", [asset(21, "photocraft-1.1.0-linux-x86_64.deb", 0)]);
  const images = (ghcr: number): RepoReleases["images"] => [{ registry: "ghcr", image: "ghcr.io/storytold/photocraft", pulls: ghcr }];
  for (const [how, after] of [["deleted", [r1]], ["drafted", [r1, { ...r2, draft: true }]], ["pre-release", [r1, { ...r2, prerelease: true }]], ["none listed", []]] as const) {
    const { db, poll, set } = await setup();
    const read = async (releases: readonly GhRelease[], pulls: number, t: number) => { set({ stars: 1, releases: [...releases], images: images(pulls) }); await poll(t); };
    const health = async (t: number) => (await dl(db, "all", t)).releases.map((x) => [x.tag, x.latest, x.downloads]);
    await read([r1], 5000, T0);
    await read([r1, r2], 5010, T0 + H);
    await read(after, 5010, T0 + 2 * H);
    if (after.length) assert.deepEqual(await health(T0 + 2 * H), [["v1.0.0", true, 5010]], how);
    await read([r1, r2], 5020, T0 + 3 * H);
    assert.deepEqual(await health(T0 + 3 * H), [["v1.1.0", true, 20], ["v1.0.0", false, 5000]], how);
  }
});

test("image pulls keep being counted after the registry's count drops or the owner is renamed", async () => {
  const { db, poll, set } = await setup();
  const r1 = release(1, "v1.0.0", "2026-10-01T00:00:00Z", [asset(11, "photocraft-1.0.0-linux-x86_64.deb", 0)]);
  const r2 = release(2, "v1.1.0", "2026-11-01T10:30:00Z", [asset(21, "photocraft-1.1.0-linux-x86_64.deb", 0)]);
  const read = async (releases: GhRelease[], pulls: number, t: number, owner = "storytold") => {
    set({ stars: 1, releases, images: [{ registry: "ghcr", image: `ghcr.io/${owner}/photocraft`, pulls }] });
    await poll(t);
  };
  const totals = async (t: number) => [(await dl(db, "all", t)).totals.downloads, (await dl(db, "today", t)).totals.downloads];
  await read([r1], 5000, T0);
  await read([r1, r2], 5010, T0 + H);
  await read([r1, r2], 100, T0 + 2 * H);
  assert.deepEqual(await totals(T0 + 2 * H), [100, 10], "All follows the lower count; the recorded increases stay");
  await read([r1, r2], 600, T0 + 3 * H);
  assert.deepEqual(await totals(T0 + 3 * H), [600, 510]);
  await read([r1, r2], 630, T0 + 4 * H, "craft");
  assert.deepEqual(await totals(T0 + 4 * H), [630, 540]);
});
