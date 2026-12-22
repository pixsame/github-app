import type { ManifestStatus } from 'visual-regression-manifest';
import { DEFAULT_CONFIG, type Config } from './config.js';
import {
  needsHuman,
  entryTargetLabel,
  entryTestFile,
  type MergedEntry,
  type MergedRun,
} from './manifest.js';
import { unboundFields } from './approval-guard.js';
import type { PrInfo } from './pr.js';
import { codeText, mdText } from './text.js';

export const MARKER_PREFIX = '<!-- pixsame-github-app:report';

/**
 * `artifacts` are the ids of the workflow artifacts the report was made from.
 * The API does not say which run attempt an artifact belongs to, so an
 * approval only ever reads exactly these artifacts.
 */
export type MarkerState = {
  runId: number;
  attempt: number;
  sha: string;
  artifacts?: number[];
};

export const renderMarker = ({ runId, attempt, sha, artifacts }: MarkerState) =>
  `${MARKER_PREFIX} run=${runId} attempt=${attempt} sha=${sha}${artifacts ? ` artifacts=${artifacts.join(',')}` : ''} -->`;

export const parseMarker = (body: string): MarkerState | null => {
  const match = body.match(
    /<!-- pixsame-github-app:report run=(\d+) attempt=(\d+) sha=([0-9a-f]{7,40})(?: artifacts=(\d+(?:,\d+)*)?)? -->/,
  );
  if (!match) return null;
  return {
    runId: Number(match[1]),
    attempt: Number(match[2]),
    sha: match[3] as string,
    artifacts:
      match[4] === undefined ? undefined : match[4].split(',').map(Number),
  };
};

export type ImageUrls = { baseline?: string; diff?: string; actual?: string };

export type Approval = { by: string; sha: string };

export type ReportContext = {
  run: MergedRun;
  runUrl: string;
  runId: number;
  attempt: number;
  headSha: string;
  /** Ids of the artifacts the run was loaded from; recorded in the marker. */
  artifactIds?: number[];
  pr: PrInfo;
  config: Config;
  /** Signed image links for an entry, `null` when images are off or missing. */
  images: (entry: MergedEntry) => ImageUrls | null;
  /** Key hashes of entries that would create a baseline in a directory without screenshots; "approve all" leaves them out. */
  unfamiliar?: ReadonlySet<string>;
  /** Entries approved from this report, by key hash. */
  approved?: Record<string, Approval>;
  /** Extra remarks shown with the notes; must already be safe Markdown (use `code`/`mdText`). */
  extraNotes?: string[];
  /** Config validation error, shown as a note. */
  configError?: string;
  /** Artifacts that matched but had already expired. */
  expiredArtifacts?: string[];
  /** Commit the app was deployed from, printed in the footer so bug reports can name it. */
  deployedCommit?: string;
};

/** The command advertised in reports: the umbrella form unless the repository configured its own. */
const commandHint = (ctx: ReportContext) =>
  ctx.config.commentCommand === DEFAULT_CONFIG.commentCommand
    ? 'pixsame approve'
    : ctx.config.commentCommand;

const footer = (ctx: ReportContext) =>
  `\n<sub>pixsame${ctx.deployedCommit ? ` · deployed ${ctx.deployedCommit.slice(0, 7)}` : ''}</sub>`;

const STATUS_LABEL: Record<ManifestStatus, string> = {
  passed: 'passed',
  failed: 'failed',
  'missing-baseline': 'missing baseline',
  created: 'created',
  updated: 'updated',
  approved: 'approved',
};

const STATUS_ICON: Record<ManifestStatus, string> = {
  passed: '✅',
  failed: '❌',
  'missing-baseline': '❓',
  created: '🆕',
  updated: '♻️',
  approved: '👍',
};

const percent = (ratio: number) => `${(ratio * 100).toFixed(2)}%`;

export const code = (value: string) => `\`${codeText(value)}\``;

export const escapeCell = (value: string) => value.replace(/\|/g, '\\|');

/**
 * Screenshot name, with what tells it from the others of that name appended:
 * its target (`linux / chrome`) when several targets share the name and, when
 * entries of one target still share it (the same name in two test files), the
 * test file as well. It is what people type to pick an entry, so entries that
 * cannot be told apart stay ambiguous and are never guessed.
 */
export const displayName = (entry: MergedEntry, run: MergedRun) => {
  const same = run.entries.filter((e) => e.entry.name === entry.entry.name);
  if (same.length < 2) return entry.entry.name;
  const label = entryTargetLabel(entry);
  const clash = same.filter((e) => entryTargetLabel(e) === label).length > 1;
  const detail = [label, clash ? entryTestFile(entry) : null].filter(Boolean);
  return detail.length
    ? `${entry.entry.name} (${detail.join(', ')})`
    : entry.entry.name;
};

/** The repository path an approval would overwrite, so a reviewer sees where the new baseline goes. */
const baselineTarget = (entry: MergedEntry) =>
  entry.repoPaths.baseline ? code(entry.repoPaths.baseline) : '–';

const statusCell = (entry: MergedEntry, ctx: ReportContext) => {
  const approval = ctx.approved?.[entry.keyHash];
  if (approval) {
    return `${STATUS_ICON.approved} approved by @${approval.by} in ${approval.sha.slice(0, 7)}`;
  }
  return `${STATUS_ICON[entry.entry.status]} ${STATUS_LABEL[entry.entry.status]}`;
};

/** The test file and title of an entry; `–` when the producer did not record a test. */
const testCell = (entry: MergedEntry) => {
  const { test } = entry.entry;
  const file = entryTestFile(entry);
  return test && file
    ? `${escapeCell(code(file))}<br>${mdText(test.titlePath.join(' › '), 300)}`
    : '–';
};

/** The largest diff ratio the entry may have; `–` when the producer did not record one. */
const maxRatio = (entry: MergedEntry) => {
  const { maxDiffRatio } = entry.entry.comparison;
  return maxDiffRatio === undefined ? '–' : percent(maxDiffRatio);
};

export const headline = (ctx: ReportContext) => {
  const { counts } = ctx.run;
  const approvedNow = Object.keys(ctx.approved ?? {}).length;
  const open = ctx.run.needsHuman.filter(
    (e) => !ctx.approved?.[e.keyHash],
  ).length;
  const parts: string[] = [];
  if (open > 0)
    parts.push(
      `${open} screenshot${open === 1 ? '' : 's'} need${open === 1 ? 's' : ''} a look`,
    );
  if (approvedNow > 0) parts.push(`${approvedNow} approved from this report`);
  if (counts.created > 0) parts.push(`${counts.created} new`);
  if (counts.updated > 0) parts.push(`${counts.updated} updated`);
  if (counts.approved > 0) parts.push(`${counts.approved} approved locally`);
  if (ctx.run.entries.length === 0) return 'no screenshots in this run';
  parts.push(`${counts.passed} passed`);
  return parts.join(', ');
};

export const conclusionFor = (ctx: ReportContext): 'success' | 'failure' => {
  const open = ctx.run.needsHuman.filter((e) => !ctx.approved?.[e.keyHash]);
  return open.length > 0 ? 'failure' : 'success';
};

const notes = (ctx: ReportContext) => {
  const lines: string[] = [];
  if (ctx.configError) {
    lines.push(
      `Config \`.github/pixsame.yml\` is invalid, using defaults: ${mdText(ctx.configError, 500)}`,
    );
  }
  for (const name of ctx.expiredArtifacts ?? []) {
    lines.push(`Artifact ${code(name)} has expired; it was ignored.`);
  }
  for (const note of ctx.extraNotes ?? []) lines.push(note);
  for (const warning of ctx.run.warnings) lines.push(mdText(warning, 500));
  for (const entry of ctx.run.needsHuman) {
    if (entry.unapprovableReason) {
      lines.push(
        `${code(displayName(entry, ctx.run))} cannot be approved from here: ${mdText(entry.unapprovableReason, 300)}.`,
      );
    } else if (entry.collidesWith.length > 0) {
      lines.push(
        `${code(displayName(entry, ctx.run))} shares its baseline file with another target; approve it on its own, not with "Approve all".`,
      );
    } else if (
      ctx.unfamiliar?.has(entry.keyHash) &&
      !ctx.approved?.[entry.keyHash]
    ) {
      lines.push(
        `${code(displayName(entry, ctx.run))} would create a new baseline at ${baselineTarget(entry)}, in a directory without any screenshots yet; "Approve all" leaves it out. Approve it by name or with its own button once the location looks right.`,
      );
    }
  }
  const unapproved = ctx.run.needsHuman.filter(
    (e) => !ctx.approved?.[e.keyHash] && !e.unapprovableReason,
  );
  const listed = (entries: MergedEntry[]) =>
    `${entries
      .slice(0, 5)
      .map((e) => code(displayName(e, ctx.run)))
      .join(
        ', ',
      )}${entries.length > 5 ? `, and ${entries.length - 5} more` : ''}`;
  const unbound = new Map<string, MergedEntry[]>();
  for (const e of unapproved) {
    const missing = unboundFields(e).join('\u0000');
    if (missing) unbound.set(missing, [...(unbound.get(missing) ?? []), e]);
  }
  for (const [missing, entries] of unbound) {
    const fields = missing.split('\u0000');
    lines.push(
      fields[0] === 'ci'
        ? `${listed(entries)}: the manifest has no \`ci\` block, so it is not bound to this run by the manifest; it is bound by the run check.`
        : `${listed(entries)}: the manifest does not say ${fields.map((f) => `\`${f}\``).join(', ')}, so it is not bound to this run by the manifest in that respect; it is bound by the run check.`,
    );
  }
  const withoutHash = unapproved.filter((e) => !e.entry.hashes?.actual);
  if (withoutHash.length) {
    lines.push(
      `${listed(withoutHash)}: the manifest has no \`hashes.actual\`, so the image is not verified against a manifest hash (only checked to be a well-formed PNG).`,
    );
  }
  if (ctx.pr.isFork) {
    lines.push(
      'This pull request comes from a fork, so the app cannot push approved baselines to it. Copy the `.actual.png` files over the baselines locally instead.',
    );
  }
  return lines.length
    ? `\n**Notes**\n\n${lines.map((l) => `- ${l}`).join('\n')}\n`
    : '';
};

const runner = (ctx: ReportContext) => {
  const first = ctx.run.sources[0]?.manifest;
  const r = first?.runner;
  if (!r) return '';
  const browser = first?.target?.browser;
  const bits = [
    r.name,
    r.version,
    browser?.name,
    browser?.version && `v${browser.version}`,
  ]
    .filter(Boolean)
    .join(' ');
  return bits ? ` · ${mdText(bits, 120)}` : '';
};

/** Body of the summary check run. */
export const renderCheckSummary = (
  ctx: ReportContext,
): { title: string; summary: string; text?: string } => {
  const title = headline(ctx);
  const rows = ctx.run.entries
    .filter((e) => e.entry.status !== 'passed')
    .map(
      (e) =>
        `| ${escapeCell(code(displayName(e, ctx.run)))} | ${testCell(e)} | ${statusCell(e, ctx)} | ${percent(e.entry.comparison.diffRatio)} / ${maxRatio(e)} | ${mdText(entryTargetLabel(e) || '–', 120)} | ${escapeCell(baselineTarget(e))} |`,
    );
  const table = rows.length
    ? `| screenshot | test | status | diff / threshold | target | baseline file |\n| --- | --- | --- | --- | --- | --- |\n${rows.join('\n')}`
    : ctx.run.entries.length === 0
      ? 'The manifest lists no screenshots, so there is nothing to compare or approve.'
      : 'Every comparison passed.';
  const summary = `[Run](${ctx.runUrl})${runner(ctx)} · commit ${ctx.headSha.slice(0, 7)}\n\n${table}\n${notes(ctx)}${footer(ctx)}`;
  const text = ctx.run.needsHuman.length
    ? `Approve from the buttons on this check, or comment \`/${commandHint(ctx)}\` (all) or \`/${commandHint(ctx)} \`name\` …\` (some) on the pull request.`
    : undefined;
  return { title, summary, text };
};

/** Body of a per-image check run. */
export const renderPerImageCheck = (
  entry: MergedEntry,
  ctx: ReportContext,
): { title: string; summary: string } => {
  const approval = ctx.approved?.[entry.keyHash];
  const title = approval
    ? `Approved by @${approval.by} in ${approval.sha.slice(0, 7)}`
    : `${STATUS_LABEL[entry.entry.status]} · diff ${percent(entry.entry.comparison.diffRatio)} (threshold ${maxRatio(entry)})`;
  const urls = ctx.images(entry);
  const images = urls
    ? ['baseline', 'diff', 'actual']
        .filter((k) => urls[k as keyof ImageUrls])
        .map((k) => `**${k}**\n\n![${k}](${urls[k as keyof ImageUrls]})`)
        .join('\n\n')
    : '';
  const location = ctx.unfamiliar?.has(entry.keyHash)
    ? ' (new baseline in a directory without any screenshots yet; not part of "Approve all")'
    : '';
  const summary = `${testCell(entry).replace('<br>', ' › ')}\n\nbaseline file: ${baselineTarget(entry)}${location}\n\n${mdText(entry.entry.message ?? '', 1000)}\n\n${images}`;
  return { title, summary };
};

const thumbnails = (entry: MergedEntry, urls: ImageUrls | null) => {
  if (!urls) return '_images disabled_';
  const cell = (label: string, url?: string) =>
    url
      ? `<a href="${url}"><img src="${url}" width="240" alt="${label}"></a>`
      : '–';
  return `<table><tr><th>old</th><th>diff</th><th>new</th></tr><tr><td>${cell('baseline', urls.baseline)}</td><td>${cell('diff', urls.diff)}</td><td>${cell('actual', urls.actual)}</td></tr></table>`;
};

/** The single PR comment. */
export const renderComment = (ctx: ReportContext): string => {
  const marker = renderMarker({
    runId: ctx.runId,
    attempt: ctx.attempt,
    sha: ctx.headSha,
    artifacts: ctx.artifactIds,
  });
  const lines: string[] = [
    marker,
    '',
    `### pixsame: ${headline(ctx)}`,
    '',
    `[Run](${ctx.runUrl})${runner(ctx)} · commit ${ctx.headSha.slice(0, 7)}`,
    '',
  ];

  const open = ctx.run.needsHuman;
  const shown = open.slice(0, ctx.config.maxCommentEntries);
  const rest = open.slice(ctx.config.maxCommentEntries);
  for (const entry of shown) {
    lines.push(
      `#### ${code(displayName(entry, ctx.run))} · ${statusCell(entry, ctx)}`,
      '',
      `${testCell(entry).replace('<br>', ' › ')} · diff ${percent(entry.entry.comparison.diffRatio)}, threshold ${maxRatio(entry)}${entryTargetLabel(entry) ? ` · ${mdText(entryTargetLabel(entry), 120)}` : ''}`,
      '',
      `baseline file: ${baselineTarget(entry)}${ctx.unfamiliar?.has(entry.keyHash) ? ' ⚠️ new location, see the notes' : ''}`,
      '',
      thumbnails(entry, ctx.images(entry)),
      '',
    );
  }
  if (rest.length) {
    lines.push(
      `<details><summary>${rest.length} more screenshot${rest.length === 1 ? '' : 's'} need a look</summary>`,
      '',
      ...rest.map(
        (e) =>
          `- ${code(displayName(e, ctx.run))} · ${statusCell(e, ctx)} · diff ${percent(e.entry.comparison.diffRatio)} · ${baselineTarget(e)}`,
      ),
      '',
      '</details>',
      '',
    );
  }

  const quiet = ctx.run.entries.filter((e) => !needsHuman(e.entry.status));
  if (quiet.length) {
    lines.push(
      `<details><summary>${quiet.length} screenshot${quiet.length === 1 ? '' : 's'} without action needed</summary>`,
      '',
      ...quiet.map(
        (e) => `- ${code(displayName(e, ctx.run))} · ${statusCell(e, ctx)}`,
      ),
      '',
      '</details>',
      '',
    );
  }

  lines.push(notes(ctx));
  if (open.some((e) => !ctx.approved?.[e.keyHash]) && ctx.pr.canPush) {
    lines.push(
      `Approve everything with \`/${commandHint(ctx)}\`, or pick some: \`/${commandHint(ctx)}\` followed by names in backticks, e.g. ${code(shown[0] ? displayName(shown[0], ctx.run) : 'name')}. The buttons on the "${ctx.config.checkName}" checks do the same.`,
    );
  }
  lines.push(footer(ctx));
  return truncate(lines.join('\n'), 65000, marker);
};

/** Keeps the body under GitHub's comment limit without losing the marker. */
export const truncate = (body: string, max: number, marker: string) => {
  if (body.length <= max) return body;
  const tail =
    '\n\n_… report truncated, see the check run for the full table._';
  const cut = body.slice(0, max - tail.length);
  const withMarker = cut.includes(marker)
    ? cut
    : `${marker}\n${cut.slice(marker.length + 1)}`;
  return `${withMarker}${tail}`;
};
