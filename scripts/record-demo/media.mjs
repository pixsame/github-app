import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';

/** Runs ffmpeg and rejects with its last output lines on failure. */
function ffmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'ffmpeg',
      ['-hide_banner', '-loglevel', 'error', '-y', ...args],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => reject(missingFfmpeg(e)));
    child.on('close', (code) =>
      code === 0
        ? resolve()
        : reject(
            new Error(
              `ffmpeg failed:\n${err.trim().split('\n').slice(-5).join('\n')}`,
            ),
          ),
    );
  });
}

const missingFfmpeg = (e) =>
  new Error(
    e.code === 'ENOENT'
      ? 'ffmpeg was not found on PATH. Install it (macOS: "brew install ffmpeg") and run again.'
      : e.message,
  );

/** Throws a clear message when ffmpeg or its H.264 encoder is missing. */
export function checkFfmpeg() {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', ['-hide_banner', '-encoders'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.on('error', (e) => reject(missingFfmpeg(e)));
    child.on('close', () =>
      out.includes('libx264')
        ? resolve()
        : reject(
            new Error(
              'This ffmpeg build has no libx264 encoder, so no .mp4 can be written.',
            ),
          ),
    );
  });
}

/** Per-clip filter: constant frame rate, same crop box as the screenshots, scaled to `width`. */
function clipFilters(clips, { crop, width, fps }) {
  const { x, y, width: w, height: h } = crop;
  const chains = clips.map(
    (_, i) =>
      `[${i}:v]fps=${fps},crop=${w}:${h}:${x}:${y},scale=${width}:-2:flags=lanczos[v${i}]`,
  );
  const labels = clips.map((_, i) => `[v${i}]`).join('');
  return `${chains.join(';')};${labels}concat=n=${clips.length}:v=1:a=0`;
}

const inputs = (clips, trimStartSec) =>
  clips.flatMap((c) => ['-ss', String(trimStartSec), '-i', c]);

async function writeGif(clips, out, opts) {
  const graph = `${clipFilters(clips, opts)},split[a][b];[a]palettegen=max_colors=${opts.colors}:stats_mode=diff[p];[b][p]paletteuse=dither=${opts.dither}`;
  await ffmpeg([
    ...inputs(clips, opts.trimStartSec),
    '-filter_complex',
    graph,
    '-loop',
    '0',
    out,
  ]);
  return (await fs.stat(out)).size;
}

/**
 * Builds the GIF from the clips. When it is over `gif.maxBytes` the settings are lowered
 * step by step (fps, colours, width). Returns the settings used and the final size.
 */
export async function buildGif(clips, out, { crop, trimStartSec, gif }) {
  const ladder = [
    {},
    { fps: 8 },
    { fps: 8, colors: 96 },
    { fps: 8, colors: 64, width: Math.round(gif.width * 0.85) },
    { fps: 6, colors: 64, width: Math.round(gif.width * 0.75) },
  ];
  let last;
  for (const step of ladder) {
    const opts = { ...gif, ...step, crop, trimStartSec };
    last = {
      settings: { width: opts.width, fps: opts.fps, colors: opts.colors },
      bytes: await writeGif(clips, out, opts),
    };
    if (last.bytes <= gif.maxBytes) {
      return { ...last, withinLimit: true };
    }
  }
  return { ...last, withinLimit: false };
}

/** H.264 mp4 of the same frames, no audio, ready for streaming. */
export async function buildMp4(clips, out, { crop, trimStartSec, mp4 }) {
  const graph = `${clipFilters(clips, { crop, width: mp4.width, fps: 30 })},format=yuv420p`;
  await ffmpeg([
    ...inputs(clips, trimStartSec),
    '-filter_complex',
    graph,
    '-c:v',
    'libx264',
    '-crf',
    String(mp4.crf),
    '-preset',
    'slow',
    '-movflags',
    '+faststart',
    '-an',
    out,
  ]);
  return (await fs.stat(out)).size;
}

/** Width and height of a PNG, read from its header. */
export async function pngSize(file) {
  const handle = await fs.open(file);
  try {
    const { buffer } = await handle.read(Buffer.alloc(24), 0, 24, 0);
    if (buffer.toString('ascii', 1, 4) !== 'PNG') {
      throw new Error(`${file} is not a PNG file.`);
    }
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  } finally {
    await handle.close();
  }
}

export const formatBytes = (n) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(2)} MB` : `${Math.round(n / 1e3)} kB`;
