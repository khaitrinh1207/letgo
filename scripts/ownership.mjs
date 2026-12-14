// Repository ownership: who manages a repository's instruction files.
//   team     - the project's tracked instruction files are read-only; the hub reaches agents through overlays.
//   personal - the operator owns the repository's AGENTS.md, so the hub manages it directly.
export const OWNERSHIP_TYPES = ['team', 'personal'];

const DEFAULT_OWNERSHIP = 'team';

// Missing, invalid and legacy (`unmanagedInstructionFiles`) declarations all read as team: the
// safe reading never edits a file somebody else may own. Invalid values are reported separately.
export function repositoryOwnership(repository) {
  return OWNERSHIP_TYPES.includes(repository?.ownership) ? repository.ownership : DEFAULT_OWNERSHIP;
}

export function ownershipProblems(config) {
  return (config?.repositories ?? [])
    .filter((repository) => repository.ownership !== undefined && !OWNERSHIP_TYPES.includes(repository.ownership))
    .map((repository) => `${repository.path}: ownership must be "team" or "personal"`);
}

export function legacyNudges(config) {
  return (config?.repositories ?? [])
    .filter((repository) => repository.unmanagedInstructionFiles !== undefined)
    .map((repository) => `${repository.path}: unmanagedInstructionFiles is legacy — replace it with "ownership": "team"`);
}
