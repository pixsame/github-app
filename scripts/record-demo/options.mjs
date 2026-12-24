import path from 'node:path';
import { parseArgs } from 'node:util';

/** A mistake in the command line. The script prints its message on one line and exits with code 2, no stack trace. */
export class UsageError extends Error {}

const OPTIONS = {
  login: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  step: { type: 'string' },
  'from-step': { type: 'string' },
  keep: { type: 'boolean' },
  cleanup: { type: 'boolean' },
  debug: { type: 'boolean' },
  'media-selftest': { type: 'string' },
  repo: { type: 'string' },
  state: { type: 'string' },
  out: { type: 'string' },
  crop: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
};

const oneLine = (text) => String(text).split('\n')[0].replace(/\.?$/, '.');

/**
 * Parses `--crop x,y,width,height` (CSS pixels, non-negative numbers, width and height above zero, the box
 * inside the viewport). Throws a UsageError that says what is wrong.
 */
export function parseCrop(text, cfg) {
  const viewport = cfg.viewport;
  const parts = text.split(',').map((p) => p.trim());
  if (parts.length !== 4 || parts.some((p) => p === '')) {
    throw new UsageError(
      `--crop needs four numbers, x,y,width,height (for example 64,80,1152,700); got "${text}".`,
    );
  }
  const [x, y, width, height] = parts.map(Number);
  if (
    parts.some((p) => !/^\d+$/.test(p.replace(/^-/, ''))) ||
    ![x, y, width, height].every(Number.isFinite)
  ) {
    throw new UsageError(
      `--crop values must be numbers; got "${text}". Example: 64,80,1152,700.`,
    );
  }
  if (x < 0 || y < 0) {
    throw new UsageError(`--crop x and y cannot be negative; got "${text}".`);
  }
  if (width <= 0 || height <= 0) {
    throw new UsageError(
      `--crop width and height must be above zero; got "${text}".`,
    );
  }
  if (x + width > viewport.width || y + height > viewport.height) {
    throw new UsageError(
      `--crop ${text} does not fit the ${viewport.width}x${viewport.height} viewport (x+width <= ${viewport.width}, y+height <= ${viewport.height}).`,
    );
  }
  if (width * cfg.deviceScaleFactor < 1200) {
    throw new UsageError(
      `--crop width ${width} gives a ${width * cfg.deviceScaleFactor} px wide screenshot at scale ${cfg.deviceScaleFactor}; the listing needs at least 1200 px.`,
    );
  }
  if (height <= cfg.anchorOffsetY) {
    throw new UsageError(
      `--crop height ${height} must be above anchorOffsetY (${cfg.anchorOffsetY}), the place of the anchor text in the box.`,
    );
  }
  return { x, y, width, height };
}

/**
 * Parses and checks the command line against the defaults. Returns `{ flags, cfg }`.
 * Every mistake in an option is a UsageError, found before anything is contacted or written.
 */
export function parseOptions(argv, defaults, stepNames) {
  let flags;
  try {
    ({ values: flags } = parseArgs({
      args: argv,
      options: OPTIONS,
      allowPositionals: false,
    }));
  } catch (error) {
    throw new UsageError(
      `${oneLine(error.message)} Run with --help for the options.`,
    );
  }
  const cfg = { ...defaults };
  if (flags.help) {
    return { flags, cfg };
  }
  for (const name of ['repo', 'state', 'out', 'crop', 'media-selftest']) {
    if (flags[name] !== undefined && flags[name].trim() === '') {
      throw new UsageError(`--${name} needs a value.`);
    }
  }
  for (const name of ['step', 'from-step']) {
    if (flags[name] !== undefined && !stepNames.includes(flags[name])) {
      throw new UsageError(
        `Unknown step "${flags[name]}" for --${name}. Steps: ${stepNames.join(', ')}`,
      );
    }
  }
  if (flags.step && flags['from-step']) {
    throw new UsageError('Use --step or --from-step, not both.');
  }
  if (flags.cleanup && (flags.step || flags['from-step'])) {
    throw new UsageError(
      '--cleanup runs the cleanup step alone; do not combine it with --step or --from-step.',
    );
  }
  const modes = ['login', 'cleanup', 'media-selftest', 'dry-run'].filter(
    (m) => flags[m],
  );
  if (modes.length > 1) {
    throw new UsageError(`--${modes.join(' and --')} cannot be combined.`);
  }
  if (flags.repo !== undefined) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(flags.repo) || flags.repo.includes('..')) {
      throw new UsageError(
        `--repo needs OWNER/NAME (letters, digits, dot, dash, underscore); got "${flags.repo}".`,
      );
    }
    cfg.repo = flags.repo;
  }
  if (flags.state !== undefined) {
    cfg.statePath = path.resolve(flags.state);
  }
  if (flags.out !== undefined) {
    cfg.outDir = path.resolve(flags.out);
  }
  if (flags.crop !== undefined) {
    cfg.crop = parseCrop(flags.crop, cfg);
  }
  if (flags['media-selftest'] !== undefined) {
    let url;
    try {
      url = new URL(flags['media-selftest']);
    } catch {
      throw new UsageError(
        `--media-selftest needs a URL such as http://localhost:8000/; got "${flags['media-selftest']}".`,
      );
    }
    if (!['http:', 'https:', 'file:'].includes(url.protocol)) {
      throw new UsageError(
        `--media-selftest takes an http, https or file URL; got "${url.protocol}".`,
      );
    }
  }
  return { flags, cfg };
}
