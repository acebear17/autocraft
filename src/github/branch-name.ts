// Branch names a person writes (an autorepin's `via`, an upstream's branch): only plain names pass, since they end up in a fetch refspec.

/** Path components of a branch: letters, digits, `_`, `-` and inner dots; never a leading dot or `-`, never `..` or `.lock` at the end. */
const COMPONENT = /^(?![.-])(?!.*\.\.)(?!.*\.lock$)[A-Za-z0-9._-]+(?<!\.)$/;

/**
 * A branch name as written (a command's `via`), or null for a name git would refuse or that could be read as anything but a branch
 * (an option, a revision expression, a ref path). It ends up in a fetch refspec, so only plain names pass.
 */
export function parseBranch(s: string): string | null {
  if (s.length > 100 || /^(?:HEAD|refs)(?:\/|$)/.test(s)) return null;
  const parts = s.split("/");
  return parts.every((p) => COMPONENT.test(p)) ? s : null;
}
