import type { Artifact, ArtifactVersion } from '@tippi/protocol';

/** The artifact the side panel shows; without a version, its newest. */
export interface ShownArtifact {
  path: string;
  versionId?: string;
}

/**
 * The version `shown` asks for. One that is gone was deleted: another may have its name and number
 * since, so none is given instead.
 */
export function findVersion(
  artifacts: readonly Artifact[],
  shown: ShownArtifact,
): ArtifactVersion | undefined {
  const versions = artifacts.find((each) => each.path === shown.path)?.versions;
  return shown.versionId ? versions?.find((each) => each.id === shown.versionId) : versions?.[0];
}

/** Whether a project path is in a chat's artifacts folder. */
export function isArtifactPath(path: string): boolean {
  return /^sessions\/[^/]+\/artifacts\/./.test(path);
}

/** A file's type as its badge shows it: `PDF`, `XLSX`. */
export function fileType(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1, dot + 5).toUpperCase() : 'FILE';
}

export const DATE_RANGES = [
  { label: 'Any date', value: 'any', days: undefined },
  { label: 'Today', value: 'today', days: 0 },
  { label: 'Last 7 days', value: 'week', days: 7 },
  { label: 'Last 30 days', value: 'month', days: 30 },
] as const;
export type DateRange = (typeof DATE_RANGES)[number]['value'];

export interface ArtifactFilter {
  name: string;
  /** A file type, or `all`. */
  type: string;
  /** A chat's ID, or `all`. */
  chat: string;
  date: DateRange;
}

/** When an artifact last changed: its newest version's time. */
export function changedAt(artifact: Artifact): number {
  return artifact.versions[0]?.createdAt ?? 0;
}

export function filterArtifacts(
  artifacts: readonly Artifact[],
  filter: ArtifactFilter,
  now: number,
): Artifact[] {
  const name = filter.name.trim().toLowerCase();
  const days = DATE_RANGES.find((range) => range.value === filter.date)?.days;
  const from = new Date(now);
  from.setHours(0, 0, 0, 0);
  if (days !== undefined) from.setDate(from.getDate() - days);
  return artifacts.filter(
    (artifact) =>
      artifact.name.toLowerCase().includes(name) &&
      (filter.type === 'all' || fileType(artifact.name) === filter.type) &&
      (filter.chat === 'all' || artifact.sessionId === filter.chat) &&
      (days === undefined || changedAt(artifact) >= from.getTime()),
  );
}
