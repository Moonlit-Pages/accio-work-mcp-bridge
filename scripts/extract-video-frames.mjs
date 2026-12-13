#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_FRAME_COUNT = 6;
export const FRAME_FORMATS = Object.freeze(['jpg', 'jpeg', 'png', 'webp']);

function parseNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

export function planFrames(durationSeconds, count = DEFAULT_FRAME_COUNT) {
  const duration = Number(durationSeconds);
  const frames = Math.trunc(Number(count));
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error('durationSeconds must be a positive number');
  }
  if (!Number.isFinite(frames) || frames < 1 || frames > 120) {
    throw new Error('count must be an integer between 1 and 120');
  }
  const step = duration / frames;
  return Array.from({ length: frames }, (_, index) => ({
    index: index + 1,
    timestamp_seconds: Number(((index + 0.5) * step).toFixed(3))
  }));
}

function run(command, args, label) {
  const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true });
  if (result.error) {
    throw new Error(`${label} failed to start (${command}): ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `${label} failed (exit ${result.status}): ${(result.stderr || result.stdout || '').trim()}`
    );
  }
  return result.stdout;
}

export function probeVideo(input, { ffprobe = 'ffprobe' } = {}) {
  const raw = run(
    ffprobe,
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'format=duration:stream=width,height,duration',
      '-of',
      'json',
      input
    ],
    'ffprobe'
  );
  const parsed = JSON.parse(raw);
  const stream = parsed.streams?.[0] ?? {};
  const duration = parseNumber(parsed.format?.duration, parseNumber(stream.duration, 0));
  if (!duration) throw new Error('could not determine video duration');
  const width = Number(stream.width) || null;
  const height = Number(stream.height) || null;
  return { duration_seconds: Number(duration.toFixed(3)), width, height };
}

export function extractVideoFrames({
  input,
  outDir,
  count = DEFAULT_FRAME_COUNT,
  format = 'jpg',
  ffmpeg = 'ffmpeg',
  ffprobe = 'ffprobe'
}) {
  const source = path.resolve(input);
  if (!fs.existsSync(source)) throw new Error(`input video not found: ${source}`);
  const frameFormat = String(format).toLowerCase();
  if (!FRAME_FORMATS.includes(frameFormat)) {
    throw new Error(`format must be one of ${FRAME_FORMATS.join(', ')}`);
  }
  const outputDir = path.resolve(outDir);
  fs.mkdirSync(outputDir, { recursive: true });

  const probe = probeVideo(source, { ffprobe });
  const planned = planFrames(probe.duration_seconds, count);
  const frames = [];
  for (const frame of planned) {
    const fileName = `frame_${String(frame.index).padStart(4, '0')}.${frameFormat}`;
    const file = path.join(outputDir, fileName);
    run(
      ffmpeg,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-ss',
        String(frame.timestamp_seconds),
        '-i',
        source,
        '-frames:v',
        '1',
        '-q:v',
        '2',
        file
      ],
      `ffmpeg frame ${frame.index}`
    );
    frames.push({
      index: frame.index,
      timestamp_seconds: frame.timestamp_seconds,
      file,
      file_name: fileName,
      width: probe.width,
      height: probe.height
    });
  }

  const metadata = {
    schema_version: 1,
    source: path.basename(source),
    extracted_at: new Date().toISOString(),
    frame_count: frames.length,
    frame_format: frameFormat,
    video: probe,
    frames
  };
  const metadataPath = path.join(outputDir, 'frames.json');
  fs.writeFileSync(metadataPath, JSON.stringify(metadata, null, 2), 'utf8');
  return { frames, metadata_path: metadataPath, metadata, video_artifact: null };
}

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key.startsWith('--')) continue;
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      args[key.slice(2)] = true;
    } else {
      args[key.slice(2)] = value;
      index += 1;
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const input = args.input ?? args.i;
  const outDir = args.out ?? args.o;
  if (!input || !outDir) {
    throw new Error(
      'Usage: node scripts/extract-video-frames.mjs --input <video> --out <dir> [--count 6] [--format jpg]'
    );
  }
  const result = extractVideoFrames({
    input,
    outDir,
    count: args.count ? Number(args.count) : DEFAULT_FRAME_COUNT,
    format: args.format ?? 'jpg',
    ffmpeg: args.ffmpeg ?? process.env.FFMPEG_PATH ?? 'ffmpeg',
    ffprobe: args.ffprobe ?? process.env.FFPROBE_PATH ?? 'ffprobe'
  });
  process.stdout.write(
    JSON.stringify(
      {
        ok: true,
        frame_count: result.frames.length,
        frame_format: result.metadata.frame_format,
        metadata_path: result.metadata_path,
        frames: result.frames.map((frame) => frame.file),
        video_artifact: null
      },
      null,
      2
    ) + '\n'
  );
}

const isMain =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main().catch((error) => {
    process.stderr.write(`extract-video-frames: ${error.message}\n`);
    process.exit(1);
  });
}
