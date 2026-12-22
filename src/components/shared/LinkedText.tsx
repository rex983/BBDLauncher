import { Fragment } from "react";

// Web addresses inside plain text: http(s)://… or www.…
const URL_PATTERN = /\b(?:https?:\/\/|www\.)[^\s<>"']+/gi;
// Punctuation that ends a sentence rather than the address.
const TRAILING = /[.,;:!?'"]+$/;

type Part = { text: string; href?: string };

export function splitLinks(text: string): Part[] {
  const parts: Part[] = [];
  let last = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    let url = match[0].replace(TRAILING, "");
    // A closing bracket belongs to the sentence unless the address opened one.
    while (/[)\]]$/.test(url)) {
      const close = url.slice(-1);
      const open = close === ")" ? "(" : "[";
      if (url.split(open).length > url.split(close).length - 1) break;
      url = url.slice(0, -1).replace(TRAILING, "");
    }
    if (!url) continue;
    const start = match.index ?? 0;
    if (start > last) parts.push({ text: text.slice(last, start) });
    parts.push({
      text: url,
      href: /^https?:\/\//i.test(url) ? url : `https://${url}`,
    });
    last = start + url.length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}

/** Plain text with any web addresses turned into links that open in a new tab. */
export function LinkedText({ text }: { text: string }) {
  return (
    <>
      {splitLinks(text).map((part, i) =>
        part.href ? (
          <a
            key={i}
            href={part.href}
            target="_blank"
            rel="noopener noreferrer"
            className="break-all text-primary underline underline-offset-2 hover:opacity-80"
          >
            {part.text}
          </a>
        ) : (
          <Fragment key={i}>{part.text}</Fragment>
        ),
      )}
    </>
  );
}
