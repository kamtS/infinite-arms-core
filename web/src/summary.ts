const SUMMARY_LIMIT = 240;

/**
 * First plain paragraph of a card body, for client view.
 * Drops factory markers, kind/priority lines, and headings.
 */
export function summarizeCardBody(markdown: string): string {
  const withoutComments = markdown.replace(/<!--[\s\S]*?-->/g, " ");
  const lines = withoutComments.split(/\r?\n/);
  const paragraphs: string[] = [];
  let bucket: string[] = [];

  const flush = () => {
    if (bucket.length === 0) return;
    paragraphs.push(bucket.join(" "));
    bucket = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      flush();
      continue;
    }
    if (/^#{1,6}\s+/.test(trimmed)) continue;
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) continue;
    if (/^(kind|priority)\s*:/i.test(trimmed)) continue;
    bucket.push(trimmed);
  }
  flush();

  const first = paragraphs.find((paragraph) => paragraph.trim().length > 0) ?? "";
  return truncateNicely(first.replace(/\s+/g, " ").trim());
}

function truncateNicely(text: string): string {
  if (text.length <= SUMMARY_LIMIT) return text;
  const windowText = text.slice(0, SUMMARY_LIMIT);
  const space = windowText.lastIndexOf(" ");
  const cut = space >= Math.floor(SUMMARY_LIMIT * 0.6) ? windowText.slice(0, space) : windowText;
  return `${cut.trimEnd()}\u2026`;
}
