import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { after, test } from "node:test";
import { createFirstFrame } from "../src/first-frame.mjs";

import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { localFixture } from "../../../test/plugin/transport-fixture.mjs";
import { stopFixtureUploader } from "../../../scripts/ci/test-cleanup.mjs";
import { createPublisherInbox } from "../../core/src/publisher-inbox.mjs";
import { createRelayServer } from "../../relay/src/server.mjs";

const tools = ["ffmpeg", "ffprobe"].filter((name) => spawnSync(name, ["-version"]).status !== 0);
const skip = tools.length ? `机器未安装 ${tools.join("、")}` : false;
const media = (...args) => execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-y", ...args]);
const hashFile = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const material = (path) => ({ path, name: basename(path), size: statSync(path).size, sha256: hashFile(path) });

const directories = [];
after(() => {
  for (const dir of directories) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

function temporaryDirectory() {
  const dir = mkdtempSync(join(tmpdir(), "hifabu-first-frame-"));
  directories.push(dir);
  return dir;
}

function fixture() {
  const dir = temporaryDirectory();
  const jpg = join(dir, "封面 % 1.png");
  media("-f", "lavfi", "-i", "color=red:size=144x192", "-frames:v", "1", "-threads:v", "1", jpg);
  const cover = material(jpg);
  const directory = join(dir, "output");
  const signal = new AbortController().signal;
  return { dir, directory, cover, options: { directory, index: 0, signal, fileOf: (file) => file } };
}

function syntheticVideo(dir, { size = "384x216", rate = "30", variable, audio = true, chapters, rotation, tenBit, hdr } = {}) {
  const path = join(dir, "source.mp4");
  const input = rotation ? join(dir, "before-rotation.mp4") : path;
  const fmt = tenBit ? "yuv420p10le" : "yuv420p";
  const audioInput = audio ? ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1.5"] : [];
  const caption = join(dir, "captions.srt");
  const metadata = join(dir, "chapters.ffmeta");
  if (chapters) {
    writeFileSync(caption, "1\n00:00:00,200 --> 00:00:00,700\nSynthetic subtitle\n");
    writeFileSync(metadata, ";FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=900\ntitle=Synthetic chapter\n");
  }
  const subtitleIndex = audio ? 2 : 1;
  media("-f", "lavfi", "-i", `testsrc2=size=${size}:rate=${rate}:duration=1.5`, ...audioInput,
    ...(chapters ? ["-i", caption, "-i", metadata] : []), "-map", "0:v", ...(audio ? ["-map", "1:a", "-c:a", "aac"] : []),
    ...(chapters ? ["-map", `${subtitleIndex}:s`, "-map_chapters", String(subtitleIndex + 1), "-c:s", "mov_text"] : []),
    ...(variable ? ["-vf", "select='not(eq(mod(n,5),1))'", "-fps_mode", "vfr"] : []),
    ...(hdr ? ["-vf", `setparams=color_primaries=bt2020:color_trc=${hdr}:colorspace=bt2020nc`, "-movflags", "+write_colr"] : []),
    "-c:v", "libx264", "-qp", "12", "-threads:v", "2", "-pix_fmt", fmt, input);
  if (rotation) media("-display_rotation:v:0", String(rotation), "-i", input, "-c", "copy", path);
  return material(path);
}

for (const [name, spec] of Object.entries({
  landscape: {}, portrait: { size: "216x384" }, "60fps": { rate: "60" },
  "29.97fps": { rate: "30000/1001" }, VFR: { variable: true },
  "subtitles and chapters": { chapters: true }, rotation: { rotation: 90 },
  "10-bit SDR": { tenBit: true }, silent: { audio: false },
})) {
  test(`ACC-firstframe-04/05: ${name}`, { skip }, async (t) => {
    const { dir, directory, cover, options } = fixture();
    const video = syntheticVideo(dir, spec);
    const make = createFirstFrame({ hashFile });
    const result = await make({ ...options, cut: { video, cover } });
    assert.equal(result.firstFrameCover, true);
    assert.equal(result.sourceSha256, video.sha256);
    assert.equal(result.coverSha256, cover.sha256);
    assert.equal(hashFile(video.path), video.sha256);
    assert.equal(hashFile(join(directory, result.file.name)), result.file.sha256);
    assert.ok(result.file.size < video.size * 3);
    t.diagnostic(`${video.size} → ${result.file.size} bytes`);
  });
}

test("ACC-firstframe-04: matching aspect wins, with general cover as fallback", { skip }, async () => {
  const { dir, cover, options } = fixture();
  const landscape = join(dir, "landscape.png");
  media("-f", "lavfi", "-i", "color=green:size=384x216", "-frames:v", "1", "-threads:v", "1", landscape);
  const matching = material(landscape);
  const video = syntheticVideo(dir);
  const make = createFirstFrame({ hashFile });
  assert.equal((await make({ ...options, cut: { video, cover, covers: { "16:9": matching } } })).coverSha256, matching.sha256);
  assert.equal((await make({ ...options, cut: { video, cover, covers: { "9:16": matching } } })).coverSha256, cover.sha256);
  assert.equal(await make({ ...options, cut: { video, covers: { "9:16": matching } } }), null);
});

test("ACC-firstframe-06: PQ, HLG, corrupt media, disk exhaustion and an oversized encode", { skip }, async () => {
  const { dir, directory, cover, options } = fixture();
  const make = createFirstFrame({ hashFile });
  for (const hdr of ["smpte2084", "arib-std-b67"]) {
    const video = syntheticVideo(dir, { hdr, tenBit: true });
    await assert.rejects(make({ ...options, cut: { video, cover } }), { code: "first_frame_hdr" });
    assert.equal(hashFile(video.path), video.sha256);
  }
  const original = syntheticVideo(dir);
  const noDisk = createFirstFrame({ hashFile, disk: async () => ({ bavail: 0, bsize: 4096 }) });
  await assert.rejects(noDisk({ ...options, cut: { video: original, cover } }), { code: "first_frame_disk" });

  const broken = join(dir, "broken.mp4");
  writeFileSync(broken, readFileSync(original.path).subarray(0, 100));
  await assert.rejects(make({ ...options, cut: { video: material(broken), cover } }), { code: "first_frame_media" });
  const solid = join(dir, "small.mp4");
  const detailed = join(dir, "detail.png");
  media("-f", "lavfi", "-i", "color=black:size=768x432:duration=0.5", "-c:v", "libx264", "-threads:v", "2", solid);
  media("-f", "lavfi", "-i", "nullsrc=size=768x432,geq=random(1)*255:128:128", "-frames:v", "1", "-threads:v", "1", detailed);
  await assert.rejects(make({ ...options, cut: { video: material(solid), cover: material(detailed) } }), { code: "first_frame_size" });
  assert.equal(existsSync(join(directory, "tiktok-first-frame-1.mp4")), false);
  assert.equal(existsSync(join(directory, "tiktok-first-frame-1.mp4.part")), false);
});

test("ACC-firstframe-07: cache checks inputs, processing options and output, and discards a partial", { skip }, async () => {
  const { dir, directory, cover, options } = fixture();
  const video = syntheticVideo(dir);
  const make = createFirstFrame({ hashFile });
  const args = { ...options, cut: { video, cover } };
  const first = await make(args);
  const output = join(directory, first.file.name);
  const record = output + ".json";
  const recordInfo = statSync(record);
  writeFileSync(output + ".part", "abandoned encode");
  assert.deepEqual(await make(args), first);
  assert.equal(statSync(record).ino, recordInfo.ino);
  assert.equal(statSync(record).mtimeMs, recordInfo.mtimeMs);
  assert.equal(existsSync(output + ".part"), false);

  const good = readFileSync(output);
  const corrupt = Buffer.from(good);
  corrupt[0] ^= 0xff;
  writeFileSync(output, corrupt);
  assert.deepEqual(await make(args), first);
  assert.deepEqual(readFileSync(output), good);
  const identity = JSON.parse(readFileSync(record));
  for (const field of ["sourceSha256", "coverSha256", "paramsSha256"]) {
    writeFileSync(record, JSON.stringify({ ...identity, [field]: "r".repeat(64) }));
    assert.deepEqual(await make(args), first);
    assert.equal(JSON.parse(readFileSync(record))[field], identity[field]);
  }
});

const exec = promisify(execFile);
const plugin = fileURLToPath(new URL("../../../plugins/hifabu/", import.meta.url));
const entry = join(plugin, "lib/hifabu.mjs");
const capability = "tiktok-api-video";
const group = "测试交付";
const accounts = [{ platform: "tiktok", name: "测试账号", backend: "tiktok-api" }, { platform: "bilibili", name: "测试账号" }];
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const save = (path, value) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });

async function eventually(probe) {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result) return result;
    await wait(35);
  }
  assert.fail("等待制作机处理投递超时");
}

async function loopback(t, dir, executable = entry, extraEnv = {}) {
  const env = { ...process.env, HIFABU_HOME: dir, CLAUDE_CONFIG_DIR: dir, ...extraEnv };
  delete env.HIFABU_DEVICE_TOKEN;
  const fixture = await localFixture(dir, { maker: executable, runCommand: (_, args, options) =>
    exec(process.execPath, [executable, ...args], { ...options, env }) });
  env.HIFABU_PLUGIN_MARKETPLACE_URL = fixture.origin;
  t.after(async () => {
    stopFixtureUploader(fixture.lock);
    await fixture.close();
  });
  return fixture;
}

function manifest(dir, number, { video, cover, platforms, covers }) {
  const file = (media) => ({ name: media.name, sha256: media.sha256, size: media.size });
  const path = join(dir, `delivery-${number}.json`);
  save(path, { schema: "hifabu.delivery/1", work: { key: `firstframe/${number}`, title: `合成样本 ${number}` },
    target: { group }, cuts: [{ video: file(video), ...(cover && { cover: file(cover) }),
      ...(platforms && { platforms }), ...(covers && { covers: Object.fromEntries(Object.entries(covers).map(([k, media]) => [k, file(media)])) }) }] });
  return path;
}

test("ACC-firstframe-02/07: cloud receipt gates on both declarations, targets and covers", { skip }, async (t) => {
  const { dir, cover } = fixture();
  const video = syntheticVideo(dir);
  const fixtureClient = await loopback(t, dir);
  const modes = [
    { service: false, publisher: true }, { service: true, publisher: false },
    { service: true, publisher: true, browser: true },
    { service: true, publisher: true, platforms: ["bilibili"] },
    { service: true, publisher: true, noCover: true },
    { service: true, publisher: true, platforms: ["tiktok", "bilibili"], expected: true },
  ];
  for (const [i, { service, publisher, browser, platforms, noCover, expected }] of modes.entries()) {
    fixtureClient.publisherFeatures = ["cut-targets", ...(publisher ? [capability] : [])];
    fixtureClient.relayFeatures = ["cut-targets", ...(service ? [capability] : [])];
    fixtureClient.groupSnapshot = { device: { name: "测试发布机" }, reportedAt: Date.now(),
      groups: [{ name: group, accounts: browser ? [{ platform: "tiktok", name: "浏览器账号" }] : accounts }] };
    const path = manifest(dir, i + 1, { video, cover: noCover ? null : cover, platforms });
    const preview = await fixtureClient.run("work", "push", path, "--dry-run");
    assert.equal(preview.warnings.some(({ code }) => code === "first_frame_planned"), !!expected);
    assert.equal(existsSync(join(fixtureClient.dataDir, "first-frame")), Boolean(i && modes[i - 1].expected));
    const { id } = await fixtureClient.run("work", "push", path);
    const delivered = await eventually(() => fixtureClient.deliveries.get(id));
    const cut = delivered.manifest.cuts[0];
    assert.equal(Boolean(cut.tiktokApiVideo), !!expected);
    assert.deepEqual(cut.video, read(path).cuts[0].video);
    assert.deepEqual(cut.cover, read(path).cuts[0].cover);
    assert.equal(delivered.blobs.length, 1 + Number(!noCover) + Number(!!expected));
    await eventually(() => !existsSync(fixtureClient.lock));
    assert.equal(existsSync(join(fixtureClient.dataDir, "first-frame", id)), false);
  }
});

test("ACC-firstframe-04/07: real direct inbox receives the same validated variant from a linked folder", {
  skip: skip || (process.platform === "win32" && "requires a local directory symlink"),
}, async (t) => {
  const { dir, cover } = fixture();
  const video = syntheticVideo(dir);
  const client = await loopback(t, dir);
  const { accountId } = read(client.credentialPath);
  const deviceId = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
  const stateDir = join(dir, ".local", "state", "versekit");
  mkdirSync(stateDir, { recursive: true });
  const inbox = createPublisherInbox({ stateDir, identity: () => ({ accountId, deviceId, refreshAt: Infinity }),
    snapshot: () => ({ device: { id: deviceId, name: "测试发布机" }, reportedAt: Date.now(), groups: [{ name: group, accounts }] }),
    refresh: async () => true, pull: async () => {}, interfaces: () => ({}),
    createRelay: (options) => createRelayServer({ ...options, freeBytes: () => 20 * 1024 ** 3 }),
    preventSleep: () => () => {},
  });
  await inbox.start();
  t.after(() => inbox.close());
  const path = manifest(dir, 1, { video, cover });
  const links = join(dir, "mounted-project");
  symlinkSync(dir, links, "dir");
  const linkedManifest = join(links, basename(path));
  const preview = await client.run("work", "push", linkedManifest, "--dry-run");
  assert.equal(preview.route, "direct");
  assert.ok(preview.warnings.some(({ code }) => code === "first_frame_planned"));
  const { id } = await client.run("work", "push", linkedManifest);
  const received = join(stateDir, "inbox-relay", accountId, "deliveries", id + ".json");
  const row = await eventually(() => existsSync(received) && read(received));
  assert.equal(row.manifest.cuts[0].video.sha256, video.sha256);
  assert.equal(row.manifest.cuts[0].tiktokApiVideo.coverSha256, cover.sha256);
  assert.equal(client.deliveries.size, 0);
  await eventually(() => !existsSync(client.lock));
  assert.equal(existsSync(join(client.dataDir, "first-frame", id)), false);
});

test("ACC-firstframe-06/08: missing or broken lazy bundle still delivers the original and explains why", async (t) => {
  for (const broken of [false, true]) await t.test(broken ? "invalid module" : "missing module", async (t) => {
    const dir = temporaryDirectory();
    const installed = join(dir, "installed");
    cpSync(plugin, installed, { recursive: true });
    const lazy = join(installed, "lib", "first-frame.mjs");
    if (broken) writeFileSync(lazy, "const this cannot load");
    else rmSync(lazy);
    const client = await loopback(t, dir, join(installed, "lib", "hifabu.mjs"));
    client.publisherFeatures = [capability];
    client.relayFeatures = [capability];
    client.groupSnapshot = { device: { name: "测试发布机" }, reportedAt: Date.now(), groups: [{ name: group, accounts }] };
    const video = join(dir, "source.mp4");
    const cover = join(dir, "cover.png");
    writeFileSync(video, "original");
    writeFileSync(cover, "cover");
    const { id } = await client.run("work", "push", manifest(dir, 1, { video: material(video), cover: material(cover) }));
    assert.equal((await eventually(() => client.deliveries.get(id))).manifest.cuts[0].tiktokApiVideo, undefined);
    await eventually(() => !existsSync(client.lock));
    const shown = await client.run("delivery", "show", id);
    assert.match(shown.notice, /首帧封面没做上，已交原片.*缺少首帧封面组件或组件无法加载/);
    assert.match(readFileSync(join(client.dataDir, "uploader-errors.jsonl"), "utf8"), /first_frame_module/);
    assert.equal((await client.run("cloud", "status")).loggedIn, true);
  });
});

const posixTools = skip || (process.platform === "win32" && "requires POSIX media wrappers");
const which = (name) => execFileSync("/bin/sh", ["-c", 'command -v "$1"', "sh", name], { encoding: "utf8" }).trim();

function mediaPath(dir, tools = ["ffprobe"]) {
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const tool of tools) symlinkSync(which(tool), join(bin, tool));
  return bin;
}

test("ACC-firstframe-06: either missing executable is independently reported", { skip: posixTools }, async (t) => {
  const { dir, cover, options } = fixture();
  const video = syntheticVideo(dir);
  const bin = mediaPath(dir, ["ffprobe", "ffmpeg"]);
  const oldPath = process.env.PATH;
  process.env.PATH = bin;
  t.after(() => { process.env.PATH = oldPath; });
  const make = createFirstFrame({ hashFile });
  const args = { ...options, cut: { video, cover } };
  const probe = join(bin, "ffprobe");
  const ffmpeg = join(bin, "ffmpeg");
  renameSync(probe, probe + ".disabled");
  await assert.rejects(make(args), { code: "first_frame_tool_missing", message: /ffprobe/ });
  renameSync(probe + ".disabled", probe);
  renameSync(ffmpeg, ffmpeg + ".disabled");
  await assert.rejects(make(args), { code: "first_frame_tool_missing", message: /ffmpeg/ });
});

test("ACC-firstframe-06: deadline stops the running media process and deletes partial output", { skip: posixTools }, async (t) => {
  const { dir, directory, cover, options } = fixture();
  const video = syntheticVideo(dir);
  const bin = mediaPath(dir);
  const pidFile = join(dir, "ffmpeg.pid");
  writeFileSync(join(bin, "ffmpeg"), `#!/bin/sh
for last do :; done
echo $$ > "${pidFile}"
echo unfinished > "$last"
exec /bin/sleep 30
`, { mode: 0o700 });
  const oldPath = process.env.PATH;
  process.env.PATH = bin;
  t.after(() => { process.env.PATH = oldPath; });
  const make = createFirstFrame({ hashFile, timeout: () => 1200 });
  await assert.rejects(make({ ...options, cut: { video, cover } }), { code: "first_frame_timeout" });
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.equal(existsSync(join(directory, "tiktok-first-frame-1.mp4.part")), false);
});

test("ACC-firstframe-05/06: plausible video whose first frame stayed original is delivered without the variant", {
  skip: posixTools,
}, async (t) => {
  const { dir, cover } = fixture();
  const video = syntheticVideo(dir);
  const bin = mediaPath(dir);
  writeFileSync(join(bin, "ffmpeg"), `#!/bin/sh
for arg do
  if [ "$arg" = libx264 ]; then
    for last do :; done
    exec /bin/cp "${video.path}" "$last"
  fi
done
exec "${which("ffmpeg")}" "$@"
`, { mode: 0o700 });
  const client = await loopback(t, dir, entry, { PATH: bin + delimiter + process.env.PATH });
  client.publisherFeatures = [capability];
  client.relayFeatures = [capability];
  client.groupSnapshot = { reportedAt: Date.now(), groups: [{ name: group, accounts }] };
  const { id } = await client.run("work", "push", manifest(dir, 1, { video, cover }));
  assert.equal((await eventually(() => client.deliveries.get(id))).manifest.cuts[0].tiktokApiVideo, undefined);
  await eventually(() => !existsSync(client.lock));
  assert.match((await client.run("delivery", "show", id)).notice, /首帧封面没做上，已交原片.*核对不通过/);
  assert.equal(existsSync(join(client.dataDir, "first-frame", id)), false);
});

test("ACC-firstframe-07: heartbeat continues during encode and upload retries keep the saved manifest", { skip: posixTools }, async (t) => {
  const { dir, cover } = fixture();
  const video = syntheticVideo(dir);
  const bin = mediaPath(dir);
  const gate = join(dir, "release-encode");
  const uses = join(dir, "encode-count");
  writeFileSync(join(bin, "ffmpeg"), `#!/bin/sh
for arg do
  if [ "$arg" = libx264 ]; then
    echo encode >> "${uses}"
    while [ ! -e "${gate}" ]; do /bin/sleep 0.05; done
    break
  fi
done
exec "${which("ffmpeg")}" "$@"
`, { mode: 0o700 });
  const client = await loopback(t, dir, entry, { PATH: bin + delimiter + process.env.PATH });
  client.publisherFeatures = [capability];
  client.relayFeatures = [capability];
  client.groupSnapshot = { reportedAt: Date.now(), groups: [{ name: group, accounts }] };
  let interruption = true;
  let firstPut;
  const path = manifest(dir, 1, { video, cover });
  const { id } = await client.run("work", "push", path);
  const jobPath = join(client.dataDir, "queue", id + ".json");
  client.response = (url, req) => {
    if (req.method !== "PUT") return;
    firstPut ??= read(jobPath).job;
    if (interruption) return { status: 503, body: { error: "retry_fixture" } };
  };
  await eventually(() => existsSync(uses));
  const before = read(jobPath).job;
  assert.equal(before.preparingFirstFrame, true);
  assert.equal(before.manifest.cuts[0].tiktokApiVideo, undefined);
  assert.equal((await client.run("delivery", "show", id)).message, "正在把封面做到视频第一帧");
  await eventually(() => read(jobPath).job.updatedAt > before.updatedAt);
  assert.equal(read(jobPath).job.uploaderPid, before.uploaderPid);
  assert.equal(firstPut, undefined);

  writeFileSync(gate, "");
  const frozen = await eventually(() => firstPut);
  assert.ok(frozen.manifest.cuts[0].tiktokApiVideo);
  assert.equal((await client.run("work", "push", path)).id, id, "repeat registration finds the frozen job");
  const worker = frozen.uploaderPid;
  process.kill(worker, "SIGTERM");
  await eventually(() => !existsSync(client.lock));

  interruption = false;
  await client.run("delivery", "list");
  const received = await eventually(() => client.deliveries.get(id));
  assert.deepEqual(received.manifest, frozen.manifest);
  assert.deepEqual(received.blobs, frozen.files.map(({ name, sha256, size }) => ({ name, sha256, size })));
  await eventually(() => !existsSync(client.lock));
  assert.equal(readFileSync(uses, "utf8"), "encode\n");
  assert.equal(existsSync(join(client.dataDir, "first-frame", id)), false);
});
