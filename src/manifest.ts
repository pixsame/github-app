import {
  targetLabel,
  mergeManifests as mergeStandardManifests,
  projectDirInRepo,
  toRepoPath,
  type Manifest,
  type ManifestSource as StandardManifestSource,
  type MergeOptions,
  type MergedEntry as StandardMergedEntry,
  type MergedRun as StandardMergedRun,
} from 'visual-regression-manifest';

// The manifest format, its validation, the merge and the selection logic live
// in the standard package; this module only binds them to where the app finds
// its manifests (a file inside a workflow artifact).
export {
  entryKey,
  keyHash,
  ManifestParseError,
  needsHuman,
  parseManifest,
  parseManifestJson,
  targetLabel,
  selectEntries,
  type EntrySelection,
  type MergeOptions,
} from 'visual-regression-manifest';

export type ManifestSource = StandardManifestSource & {
  artifactId: number;
  artifactName: string;
  /** Path of the manifest inside the artifact zip. */
  zipPath: string;
  manifest: Manifest;
};

export type MergedEntry = StandardMergedEntry<ManifestSource>;

/**
 * What tells an entry from others of its name, for people: `linux / chrome`,
 * `linux / chrome (docker chromium)`, `''` when the manifest says nothing.
 * The entry's own `target` wins over its manifest's.
 */
export const entryTargetLabel = (merged: MergedEntry): string =>
  targetLabel(merged.entry, merged.source.manifest);
export type MergedRun = StandardMergedRun<ManifestSource>;

/** How a manifest is named in warnings and errors: `<artifact name>:<path in the zip>`. */
export const sourceLabel = (
  source: Pick<ManifestSource, 'artifactName' | 'zipPath'>,
) => `${source.artifactName}:${source.zipPath}`;

/**
 * `mergeManifests` from the standard package, with every source labelled by
 * its artifact and zip path so warnings say where a manifest came from.
 */
export const mergeManifests = (
  sources: ManifestSource[],
  opts: MergeOptions = {},
): MergedRun =>
  mergeStandardManifests(
    sources.map((source) => ({
      ...source,
      label: source.label ?? sourceLabel(source),
      // a manifest that does not say where it sits in the repository gets the
      // configured directory, so paths shown for it resolve like the merged ones
      manifest:
        source.manifest.projectDir === undefined && opts.projectRootHint
          ? { ...source.manifest, projectDir: opts.projectRootHint }
          : source.manifest,
    })),
    opts,
  );

/**
 * The test file of an entry as a repository path for people to read. The
 * manifest holds it relative to the manifest file (`../e2e/home.cy.ts`), which
 * says little in a report; falls back to that form when the manifest's place
 * in the repository is unknown. `null` when the producer recorded no test.
 */
export const entryTestFile = (merged: MergedEntry): string | null => {
  const filePath = merged.entry.test?.filePath;
  if (!filePath) {
    return null;
  }
  return (
    toRepoPath(projectDirInRepo(merged.source.manifest), filePath) ?? filePath
  );
};
