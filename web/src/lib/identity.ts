import type { GithubAppStatus, TrackedRepo } from "../api/types";

/** Why the app identity cannot be used for the repo, or null when the app is registered and the repo is in its installation. */
export function appIdentityBlocker(s: GithubAppStatus, r: Pick<TrackedRepo, "owner" | "name">): string | null {
  if (!s.configured) return "No GitHub App is registered.";
  if (s.error) return "GitHub could not be read, so the installation is unknown.";
  if (r.owner === null) return `${r.name} has no owner recorded; track it as owner/name.`;
  const owner = r.owner;
  const inst = s.installations.find((i) => i.owner.toLowerCase() === owner.toLowerCase());
  if (!inst) return `The GitHub App is not installed on ${owner}.`;
  if (inst.selection === "selected" && !inst.repos.some((x) => x.toLowerCase() === `${owner}/${r.name}`.toLowerCase())) return `${owner}/${r.name} is not in the GitHub App's installation.`;
  return null;
}
