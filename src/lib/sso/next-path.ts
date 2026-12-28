/**
 * A path inside the app someone was opening ("/cases/123?tab=notes"), passed
 * through the launcher and back. Relative paths only, so it can't be turned
 * into a redirect to another site.
 */
export function safeNextPath(raw: string | null | undefined): string | null {
  if (!raw || raw.length > 2000) return null;
  if (!raw.startsWith("/") || raw.startsWith("//")) return null;
  // No backslashes or control characters anywhere: browsers read "\\" as "/"
  // and drop tabs and newlines, so "/\\evil.com" and "/\t/evil.com" leave the site.
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) return null;
  return raw;
}
