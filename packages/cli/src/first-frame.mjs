import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";

const maxVideoBytes = 4_000_000_000;
const videoFormats = "mov,matroska,webm,avi,mpegts";
const coverFormats = "png_pipe,jpeg_pipe,webp_pipe,bmp_pipe,tiff_pipe";
const localInput = (formats) => ["-protocol_whitelist", "file", "-format_whitelist", formats];
const input = (formats, path) => [...localInput(formats), "-i", "file:" + path];
const ffmpeg = ["-nostdin", "-v", "error", "-xerror", "-filter_threads", "1", "-filter_complex_threads", "1"];
export const firstFrameTimeoutMs = (seconds) => Math.min(30 * 60_000, Math.max(60_000, seconds * 3_000));
const problem = (code, message) => Object.assign(new Error(message), { code });
const verificationFailed = () => problem("first_frame_verify", "副本的首帧、时间轴或媒体内容核对不通过。");

// An IPC supervisor kills the media process even if the uploader is forcibly
// terminated. It forwards stdout and stderr through the pipes owned by Node.
const supervise = `
  const { spawn } = require("node:child_process");
  const [command, ...args] = process.argv.slice(1);
  const child = spawn(command, args, { stdio: ["ignore", 1, 2], windowsHide: true });
  const stop = () => child.kill("SIGKILL");
  process.on("disconnect", stop);
  process.on("message", stop);
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  if (!process.connected) stop();
  child.on("error", (err) => process.send?.({ code: err.code }, () => {}));
  child.on("close", (code) => process.exit(code ?? 1));
`;

function runLocal(command, args, { signal, monitor }) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", supervise, "--", command, ...args], {
      stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true,
    });
    const chunks = [];
    let length = 0;
    let stderr = "";
    let spawnCode;
    let error;
    let checking = false;
    const stop = (reason) => {
      error ??= reason;
      if (child.connected) child.send("stop", () => {});
    };
    const abort = () => stop(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const interval = monitor && setInterval(async () => {
      if (checking || error) return;
      checking = true;
      try { await monitor(); } catch (err) { stop(err); }
      finally { checking = false; }
    }, 150);
    child.on("message", ({ code }) => { spawnCode = code; });
    child.on("error", stop);
    child.stdout.on("data", (chunk) => {
      length += chunk.length;
      if (length > 32 * 1024 * 1024) stop(verificationFailed());
      else chunks.push(chunk);
    });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4096); });
    child.on("close", (code) => {
      clearInterval(interval);
      signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else if (spawnCode === "ENOENT") reject(problem("first_frame_tool_missing", `找不到 ${command}。`));
      else if (/no space left|disk full/i.test(stderr)) reject(problem("first_frame_disk", "制作机磁盘空间不足。"));
      else if (code !== 0 || stderr) reject(problem("first_frame_media", `${command} 无法处理或完整读取素材。`));
      else resolve(Buffer.concat(chunks));
    });
  });
}

async function localFile(file) {
  if (!isAbsolute(file.path)) throw problem("first_frame_source", "素材不是本机文件。");
  const path = await realpath(file.path);
  const info = await stat(path);
  if (!info.isFile() || info.size !== file.size) {
    throw problem("first_frame_source", "素材在登记后发生变化。");
  }
  return { path, info, sha256: file.sha256.toLowerCase() };
}

async function assertUnchanged({ path, info }) {
  const current = await stat(path);
  if (["dev", "ino", "size", "mtimeMs", "ctimeMs"].some((field) => info[field] !== current[field])) {
    throw problem("first_frame_source", "处理期间素材发生变化。");
  }
}

function geometry(stream) {
  const rotation = Number(stream.side_data_list?.find(({ rotation }) => rotation != null)?.rotation ?? 0);
  const [num, den] = (stream.sample_aspect_ratio ?? "1:1").split(":").map(Number);
  const sar = num > 0 && den > 0 ? num / den : 1;
  const sideways = Math.abs(rotation) % 180 === 90;
  const width = sideways ? stream.height : stream.width * sar;
  const height = sideways ? stream.width * sar : stream.height;
  return { width: Math.ceil(width / 2) * 2, height: Math.ceil(height / 2) * 2 };
}

function coverFor(cut, width, height) {
  const match = Object.entries(cut.covers ?? {}).find(([ratio]) => {
    const [w, h] = ratio.split(":").map(Number);
    return Math.abs(width * h / (height * w) - 1) <= 0.02;
  });
  return match?.[1] ?? cut.cover;
}

function timestamps(records, fields, timeBase) {
  const [num, den] = timeBase.split("/").map(BigInt);
  const gcd = (a, b) => b === 0n ? a : gcd(b, a % b);
  return records.map((record) => fields.map((field) => {
    if (record[field] == null || record[field] === "N/A") return null;
    const value = BigInt(record[field]) * num;
    const divisor = gcd(value < 0 ? -value : value, den);
    return `${value / divisor}/${den / divisor}`;
  }));
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const cacheVersion = 2;

function videoTimelineMatches(original, rendered, sourceFrames, outputFrames) {
  if (!sourceFrames.length || sourceFrames.length !== outputFrames.length) return false;
  const [sourceNum, sourceDen] = original.time_base.split("/").map(BigInt);
  const [outputNum, outputDen] = rendered.time_base.split("/").map(BigInt);
  if (sourceNum <= 0n || sourceDen <= 0n || outputNum <= 0n || outputDen <= 0n) return false;
  const withinMillisecond = (source, output) => {
    if (!Number.isSafeInteger(source) || !Number.isSafeInteger(output)) return false;
    const difference = BigInt(source) * sourceNum * outputDen - BigInt(output) * outputNum * sourceDen;
    const bound = sourceDen * outputDen;
    return difference * 1000n >= -bound && difference * 1000n <= bound;
  };
  // Compare absolute presentation timestamps, including the first frame. A
  // container can report a different stream start after muxing an edit list.
  const duration = (stream, frames) => {
    if (Number.isSafeInteger(stream.duration_ts)) return stream.duration_ts;
    const last = frames.at(-1);
    return last.best_effort_timestamp - frames[0].best_effort_timestamp + (last.duration ?? last.pkt_duration);
  };
  return withinMillisecond(duration(original, sourceFrames), duration(rendered, outputFrames)) &&
    sourceFrames.every((frame, i) => withinMillisecond(frame.best_effort_timestamp, outputFrames[i].best_effort_timestamp));
}

function containerDurationMatches(original, rendered) {
  const micros = ({ format }) => Math.round(Number(format?.duration) * 1_000_000);
  return Math.abs(micros(original) - micros(rendered)) <= 1000;
}

export function createFirstFrame({ hashFile, disk = statfs, timeout = firstFrameTimeoutMs }) {
  return async function makeFirstFrame({ cut, fileOf, directory, index, signal: parent }) {
    const started = Date.now();
    const destination = join(directory, `tiktok-first-frame-${index + 1}.mp4`);
    const partial = destination + ".part";
    const record = destination + ".json";
    const controller = new AbortController();
    const signal = AbortSignal.any([parent, controller.signal]);
    let timer;
    const arm = (ms) => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(problem("first_frame_timeout", "处理时间超过上限。")), Math.max(0, started + ms - Date.now()));
    };
    const probe = async (path, args) => JSON.parse(await runLocal("ffprobe",
      ["-v", "error", "-of", "json", ...args, ...localInput(videoFormats), "file:" + path], { signal }));
    const metadata = (path) => probe(path, ["-show_streams", "-show_format", "-show_chapters"]);
    const transcode = (args, monitor) => runLocal("ffmpeg", [...ffmpeg, ...args], { signal, monitor });
    const removeOutputs = () => Promise.all([partial, destination, record].map((path) => rm(path, { force: true })));
    const availableBytes = async () => {
      const { bavail, bsize } = await disk(directory);
      return bavail * bsize;
    };
    try {
      arm(60_000);
      const sourceFile = await localFile(fileOf(cut.video));
      const source = sourceFile.path;
      const original = await metadata(source);
      const video = original.streams?.find((stream) => stream.codec_type === "video" && !stream.disposition?.attached_pic);
      const duration = Number(original.format?.duration);
      if (!video || !(duration > 0)) throw problem("first_frame_media", "读不到原片的画面或时长。");
      arm(timeout(duration));
      if (original.streams.some((stream) => ["smpte2084", "arib-std-b67"].includes(stream.color_transfer) ||
        /dovi|dolby vision/i.test(JSON.stringify(stream.side_data_list ?? [])) ||
        ["dvhe", "dvh1"].includes(stream.codec_tag_string))) {
        throw problem("first_frame_hdr", "原片带有 HDR 标记。");
      }
      const { width, height } = geometry(video);
      const cover = coverFor(cut, width, height);
      if (!cover) return null;
      const imageFile = await localFile(fileOf(cover));
      const image = imageFile.path;
      for (const file of [sourceFile, imageFile]) {
        if (await hashFile(file.path, { signal }) !== file.sha256) {
          throw problem("first_frame_source", "素材在登记后发生变化。");
        }
      }
      const maxBytes = Math.min(maxVideoBytes, cut.video.size * 3);
      const highDepth = /(?:10|12|14|16)(?:le|be)$/.test(video.pix_fmt);
      const pix = highDepth ? "yuv420p10le" : "yuv420p";
      const coverFilter = `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=${pix}`;
      const videoFilter = `[0:${video.index}]scale=${width}:${height},setsar=1,format=${pix}[original];` +
        `[1:v:0]${coverFilter}[cover];[original][cover]overlay=format=${highDepth ? "yuv420p10" : "yuv420"}:enable='eq(n,0)'[out]`;
      const preserved = original.streams.filter(({ codec_type }) => ["audio", "subtitle"].includes(codec_type));
      const transfer = ["color_range", "color_space", "color_trc", "color_primaries"].flatMap((key) => {
        const value = video[key === "color_trc" ? "color_transfer" : key];
        const option = key === "color_space" ? "colorspace" : key;
        return value && value !== "unknown" ? ["-" + option, value] : [];
      });
      const encodeOptions = ["-filter_complex", videoFilter, "-map", "[out]", ...preserved.flatMap(({ index }) => ["-map", "0:" + index]),
        "-map_chapters", "0", "-c", "copy", "-c:v", "libx264", "-pix_fmt", pix, "-crf", "18", "-preset", "fast",
        ...transfer, "-fps_mode", "passthrough", "-enc_time_base", "demux", "-avoid_negative_ts", "disabled",
        "-flush_packets", "1", "-fs", String(maxBytes), "-f", "mp4"];
      const paramsSha256 = createHash("sha256").update(JSON.stringify([cacheVersion, ffmpeg, encodeOptions])).digest("hex");
      const identity = { sourceSha256: cut.video.sha256, coverSha256: cover.sha256, paramsSha256 };
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await rm(partial, { force: true });
      const describe = (sha256, size) => ({ file: { name: basename(destination), sha256, size },
        firstFrameCover: true, sourceSha256: cut.video.sha256, coverSha256: cover.sha256 });
      const cached = await readFile(record, "utf8").then(JSON.parse).catch(() => null);
      if (cached && Object.keys(identity).every((key) => cached[key] === identity[key])) {
        const size = (await stat(destination).catch(() => null))?.size;
        if (size > 0 && size <= maxBytes && size === cached.size && await hashFile(destination, { signal }) === cached.sha256) {
          await Promise.all([assertUnchanged(sourceFile), assertUnchanged(imageFile)]);
          signal.throwIfAborted();
          return describe(cached.sha256, size);
        }
      }

      await removeOutputs();
      if (await availableBytes() < Math.min(cut.video.size, maxBytes)) {
        throw problem("first_frame_disk", "制作机磁盘空间不足。");
      }
      const checkSize = async () => {
        let size = 0;
        try { size = (await stat(partial)).size; } catch (err) { if (err.code !== "ENOENT") throw err; }
        if (size >= maxBytes) throw problem("first_frame_size", "副本达到体积上限。");
        if (await availableBytes() <= 0) throw problem("first_frame_disk", "制作机磁盘空间不足。");
      };
      await transcode(["-copyts", ...input(videoFormats, source), ...input(coverFormats, image),
        ...encodeOptions, partial], checkSize);
      await checkSize();
      const rendered = await metadata(partial);
      const [outVideo, ...outStreams] = rendered.streams.filter(({ codec_type }) => codec_type !== "data");
      const chapterTimes = (meta) => (meta.chapters ?? []).map(({ start_time, end_time, tags }) => [start_time, end_time, tags]);
      if (outVideo?.width !== width || outVideo?.height !== height || !containerDurationMatches(original, rendered) ||
        !same(chapterTimes(original), chapterTimes(rendered)) || outStreams.length !== preserved.length) throw verificationFailed();

      const frames = async (path, stream) => {
        const result = await probe(path, ["-select_streams", String(stream.index), "-show_frames",
          "-show_entries", "frame=best_effort_timestamp,duration,pkt_duration"]);
        return result.frames ?? [];
      };
      if (!videoTimelineMatches(video, outVideo, await frames(source, video), await frames(partial, outVideo))) {
        throw verificationFailed();
      }
      const packets = async (path, stream) => {
        const { packets = [] } = await probe(path, ["-select_streams", String(stream.index), "-show_packets",
          "-show_data_hash", "sha256", "-show_entries", "packet=pts,dts,duration,data_hash:packet_side_data=side_data_type,skip_samples,discard_padding"]);
        return [packets.map(({ data_hash, side_data_list }) => [data_hash, side_data_list]), timestamps(packets, ["pts", "dts", "duration"], stream.time_base)];
      };
      for (const [i, stream] of preserved.entries()) {
        const output = outStreams[i];
        if (stream.codec_name !== output.codec_name || stream.start_time !== output.start_time ||
          !same(await packets(source, stream), await packets(partial, output))) throw verificationFailed();
      }
      const pixels = (path, formats, filter) => transcode([
        ...input(formats, path), "-vf", filter,
        "-frames:v", "1", "-c:v", "rawvideo", "-threads:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1",
      ]);
      const expected = await pixels(image, coverFormats, coverFilter + ",scale=96:96");
      const first = await pixels(partial, videoFormats, "scale=96:96");
      const difference = first.reduce((sum, value, i) => sum + Math.abs(value - expected[i]), 0) / first.length;
      if (first.length !== 96 * 96 * 3 || first.length !== expected.length || difference > 5) throw verificationFailed();

      // ffprobe decoded every video frame. Also decode every copied audio stream.
      if (preserved.some(({ codec_type }) => codec_type === "audio")) {
        await transcode([...input(videoFormats, partial), "-map", "0:a", "-f", "null", "-"]);
      }
      const { size } = await stat(partial);
      const sha256 = await hashFile(partial, { signal });
      await Promise.all([assertUnchanged(sourceFile), assertUnchanged(imageFile)]);
      signal.throwIfAborted();
      await rename(partial, destination);
      await writeFile(record, JSON.stringify({ ...identity, sha256, size }), { mode: 0o600 });
      return describe(sha256, size);
    } catch (err) {
      await removeOutputs().catch(() => {});
      if (parent.aborted) throw parent.reason;
      if (err.code === "ENOSPC") throw problem("first_frame_disk", "制作机磁盘空间不足。");
      throw err;
    } finally {
      clearTimeout(timer);
    }
  };
}
