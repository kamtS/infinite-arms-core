interface DigestItem {
  text: string;
  url?: string;
}

export interface DigestSection {
  heading: string;
  /** One plain line under the heading that says what the section holds. */
  note: string;
  items: DigestItem[];
}

export const DIGEST_FOOTER = "Infinite Arms · One sign-off.";

const htmlCharacters: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => htmlCharacters[char]!);
}

/** Only http(s) links are rendered; anything else (javascript:, data:, ...) is dropped. */
function safeUrl(value: string | undefined): string | undefined {
  if (!value || !/^https?:\/\//i.test(value)) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function escapeMarkdown(value: string): string {
  return value.replace(/[&<>]/g, (char) => htmlCharacters[char]!).replace(/[\\`_*\[\]~]/g, "\\$&");
}

export function renderTemplate(subject: string, window: string, sections: DigestSection[]) {
  const markdown = [`# ${escapeMarkdown(subject)}`, window, ...sections.map(({ heading, note, items }) =>
    `## ${escapeMarkdown(heading)}\n\n${escapeMarkdown(note)}\n\n${items.length ? items.map(({ text, url: rawUrl }) => {
      const url = safeUrl(rawUrl);
      return `- ${escapeMarkdown(text)}${url ? ` · [Pull request](${url.replace(/[()]/g, "\\$&")})` : ""}`;
    }).join("\n") : "Nothing here."}`
  ), "---", DIGEST_FOOTER].join("\n\n") + "\n";

  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;background:#f7f4ee;color:#1c1917;font-family:system-ui,sans-serif">
<main style="max-width:560px;box-sizing:border-box;margin:0 auto;padding:28px 20px;line-height:1.5">
<h1 style="font-size:24px;line-height:1.25;margin:0 0 8px">${escapeHtml(subject)}</h1>
<p style="margin:0 0 20px">${escapeHtml(window)}</p>
${sections.map(({ heading, note, items }) => `<section style="border-top:1px solid #e4ddd2;padding:12px 0">
<h2 style="font-size:17px;margin:0 0 2px">${escapeHtml(heading)}</h2>
<p style="margin:0 0 8px;color:#57534e;font-size:14px">${escapeHtml(note)}</p>
${items.length ? `<ul style="padding-left:20px;margin:0">${items.map(({ text, url: rawUrl }) => {
  const url = safeUrl(rawUrl);
  return `<li>${escapeHtml(text)}${url ? ` · <a href="${escapeHtml(url)}" style="color:#1f4d3a">Pull request</a>` : ""}</li>`;
}).join("")}</ul>` : "<p style=\"margin:0\">Nothing here.</p>"}
</section>`).join("\n")}
<footer style="border-top:1px solid #e4ddd2;margin-top:12px;padding-top:12px;color:#57534e;font-size:13px">${escapeHtml(DIGEST_FOOTER)}</footer>
</main>
</body>
</html>`;
  return { markdown, html };
}
