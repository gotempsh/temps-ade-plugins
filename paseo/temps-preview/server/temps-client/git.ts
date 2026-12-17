/**
 * Guess the Temps project slug for a checkout when the user hasn't configured one.
 * Temps slugs default to the repo name, lowercased with non-alphanumerics as dashes.
 */
export function slugFromRemote(remoteUrl: string | null | undefined): string | null {
  if (!remoteUrl) return null;
  const m = remoteUrl.trim().match(/([^/:]+?)(?:\.git)?\/?$/);
  if (!m?.[1]) return null;
  const slug = m[1].toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || null;
}
