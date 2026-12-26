// Safe-subset Markdown renderer for untrusted post bodies.
// Strategy: HTML-escape everything first, then apply formatting on the
// escaped text. Raw HTML never passes through; links are http/https only;
// images are never auto-loaded (alt text + link instead).

export function escapeHtml(text) {
  return String(text ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]);
}

const SAFE_URL = /^https?:\/\/[^\s<>"']+$/i;

function renderInline(escaped) {
  // Protect inline code spans from further formatting.
  const codes = [];
  let s = escaped.replace(/`([^`\n]+)`/g, (_, code) => {
    codes.push(code);
    return `\u0000${codes.length - 1}\u0000`;
  });
  // Images: ![alt](url) -> link with alt text, never an <img>.
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, alt, url) =>
    SAFE_URL.test(url)
      ? `<a href="${url}" rel="noopener noreferrer" target="_blank">${alt || url}</a>`
      : m);
  // Links: [text](url), http/https only.
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, text, url) =>
    SAFE_URL.test(url)
      ? `<a href="${url}" rel="noopener noreferrer" target="_blank">${text}</a>`
      : m);
  // Bare URLs.
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<>"')]+)/g,
    (_, pre, url) => `${pre}<a href="${url}" rel="noopener noreferrer" target="_blank">${url}</a>`);
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  s = s.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[Number(i)]}</code>`);
  return s;
}

function isTableSeparator(line) {
  return /^\s*\|?[\s:|-]+\|?\s*$/.test(line) && line.includes("-");
}

function splitRow(line) {
  return line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
}

export function renderMarkdown(source) {
  const lines = String(source ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let i = 0;
  let listType = null;
  const closeList = () => { if (listType) { out.push(`</${listType}>`); listType = null; } };

  while (i < lines.length) {
    const line = lines[i];
    // Fenced code block.
    if (/^\s*```/.test(line)) {
      closeList();
      const buf = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) buf.push(lines[i++]);
      i++; // closing fence (or EOF)
      out.push(`<pre><code>${escapeHtml(buf.join("\n"))}</code></pre>`);
      continue;
    }
    if (!line.trim()) { closeList(); i++; continue; }
    // Table: header row + separator row.
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      closeList();
      const head = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        rows.push(splitRow(lines[i++]));
      }
      const th = head.map((c) => `<th>${renderInline(escapeHtml(c))}</th>`).join("");
      const trs = rows.map((r) =>
        `<tr>${head.map((_, j) => `<td>${renderInline(escapeHtml(r[j] ?? ""))}</td>`).join("")}</tr>`).join("");
      out.push(`<div class="table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${trs}</tbody></table></div>`);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      closeList();
      const level = Math.min(heading[1].length + 2, 6); // page h1/h2 reserved
      out.push(`<h${level}>${renderInline(escapeHtml(heading[2]))}</h${level}>`);
      i++;
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { closeList(); out.push("<hr>"); i++; continue; }
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      closeList();
      const buf = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      out.push(`<blockquote>${renderMarkdown(buf.join("\n"))}</blockquote>`);
      continue;
    }
    const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (ul || ol) {
      const type = ul ? "ul" : "ol";
      if (listType !== type) { closeList(); out.push(`<${type}>`); listType = type; }
      out.push(`<li>${renderInline(escapeHtml((ul || ol)[1]))}</li>`);
      i++;
      continue;
    }
    closeList();
    // Paragraph: consecutive plain lines joined with <br>.
    const buf = [line];
    i++;
    while (i < lines.length && lines[i].trim() &&
           !/^\s*(```|#{1,6}\s|>\s?|[-*+]\s|\d+[.)]\s)/.test(lines[i]) &&
           !(lines[i].includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]))) {
      buf.push(lines[i++]);
    }
    out.push(`<p>${buf.map((l) => renderInline(escapeHtml(l))).join("<br>")}</p>`);
  }
  closeList();
  return out.join("\n");
}
