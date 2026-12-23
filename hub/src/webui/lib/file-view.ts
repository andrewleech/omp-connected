// Pure helpers behind the Files tab's file viewer: deciding which files open
// in it, decoding text, and building the sandboxed rendered documents.
//
// Markdown cannot run scripts. HTML runs scripts in an opaque-origin sandbox.

import { joinPath, normalisePath } from "./file-paths";
import { marked } from "marked";


/** Files larger than 10 MiB are offered as downloads only. */
export const MAX_VIEW_BYTES = 10 * 1024 * 1024;

export type ViewKind = "markdown" | "html" | "text" | "pdf";

const BINARY_EXTENSIONS = new Set(
  (
    "png jpg jpeg gif webp svg ico bmp tif tiff heic avif zip gz tgz bz2 xz zst 7z rar tar " +
    "bin elf exe dll so o a obj lib dylib class jar war wasm pyc pyd whl " +
    "mp3 mp4 m4a mov avi mkv webm ogg wav flac woff woff2 ttf otf eot " +
    "sqlite sqlite3 db iso img dmg apk deb rpm uf2 hex dfu"
  ).split(" "),
);

function extension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** How a file is shown: Markdown, HTML and PDF have rendered forms. */
export function viewKind(name: string): ViewKind {
  const ext = extension(name);
  if (ext === "md" || ext === "markdown" || ext === "mdown") return "markdown";
  if (ext === "html" || ext === "htm") return "html";
  if (ext === "pdf") return "pdf";
  return "text";
}

/**
 * Whether a click on `name` should try the viewer. PDFs are previewable;
 * other binary and large files remain downloads.
 */
export function opensInViewer(name: string, size: number): boolean {
  if (size > MAX_VIEW_BYTES) return false;
  return !BINARY_EXTENSIONS.has(extension(name));
}

/** A bookmarkable viewer URL on the hub's public origin. */
export function directFileUrl(
  apiBase: string,
  publicOrigin: string,
  path: string,
): string {
  const url = new URL("/", publicOrigin);
  url.searchParams.set("filePreview", new URL(apiBase).pathname);
  url.searchParams.set("path", path);
  return url.href;
}

/** The text of `bytes`, or null when it is not UTF-8 text (NUL bytes or invalid sequences). */
export function decodeText(bytes: ArrayBuffer): string | null {
  const view = new Uint8Array(bytes);
  if (view.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(view);
  } catch {
    return null;
  }
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function cspMeta(imageSources: string): string {
  return `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src ${imageSources}">`;
}

const RENDERED_CSS = `
:root { color-scheme: dark; }
body { background: #0d1117; color: #e6edf3; font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; margin: 0 auto; padding: 1em; overflow-wrap: anywhere; }
h1, h2, h3, h4, h5, h6 { color: #f0f6fc; margin: 1.5em 0 .5em; }
h1, h2 { border-bottom: 1px solid #30363d; padding-bottom: .3em; }
a { color: #58a6ff; text-decoration: none; }
a:hover { text-decoration: underline; }
code { background: #161b22; border-radius: 6px; font-size: 85%; padding: .2em .4em; }
pre { background: #161b22; border-radius: 6px; overflow-x: auto; padding: 1em; }
pre code { background: none; padding: 0; }
blockquote { border-left: 4px solid #30363d; color: #8b949e; margin: 0; padding: .5em 1em; }
table { border-collapse: collapse; display: block; margin: 1em 0; overflow-x: auto; }
th, td { border: 1px solid #30363d; padding: .4em .8em; text-align: left; }
th { background: #161b22; }
img { max-width: 100%; }
hr { border: 0; border-top: 1px solid #30363d; margin: 2em 0; }
`;

const SVG_ELEMENTS = new Set([
  "svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline",
  "polygon", "text", "tspan", "title", "defs", "marker",
]);
const SVG_ATTRIBUTES = new Set([
  "xmlns", "viewbox", "width", "height", "x", "y", "x1", "y1", "x2", "y2",
  "cx", "cy", "r", "rx", "ry", "d", "points", "fill", "stroke",
  "stroke-width", "stroke-dasharray", "text-anchor", "dominant-baseline",
  "font-family", "font-size", "marker-end", "id", "transform",
]);

/** Keep embedded SVG to inert geometry and presentation attributes only. */
function sanitizeSvg(source: string): string {
  const withoutActive = source
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|foreignObject|style|iframe|audio|video)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<(script|foreignObject|style|iframe|audio|video)\b[^>]*\/?>/gi, "");
  return withoutActive.replace(/<\/?([A-Za-z][\w:-]*)\b([^>]*)>/g, (tag, rawName: string, rawAttrs: string) => {
    const name = rawName.toLowerCase();
    if (!SVG_ELEMENTS.has(name)) return "";
    if (tag.startsWith("</")) return `</${name}>`;
    let attrs = "";
    for (const match of rawAttrs.matchAll(/([A-Za-z][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)) {
      const attr = match[1]!;
      const value = match[2] ?? match[3] ?? match[4] ?? "";
      if (!SVG_ATTRIBUTES.has(attr.toLowerCase()) || /^on/i.test(attr)) continue;
      if ((attr === "marker-end" || attr === "fill" || attr === "stroke") && /url\s*\(/i.test(value)) continue;
      attrs += ` ${attr}="${escapeHtml(value)}"`;
    }
    return `<${name}${attrs}${/\/\s*>$/.test(tag) ? "/>" : ">"}`;
  });
}
/** Where a Markdown document's relative images are fetched from. */
export interface ImageSource {
  /** Absolute origin plus the session API prefix, with no trailing slash. */
  apiBase: string;
  /** Directory of the Markdown file, relative to the session root. */
  dir: string;
}

/**
 * Resolves `href` against `dir` the way a browser would for a relative URL,
 * returning a path in the same form as `dir` (session-root-relative or
 * absolute), or null when `href` has a scheme, is protocol-relative, or climbs
 * above the start of `dir`.
 */
export function resolveRelative(dir: string, href: string): string | null {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//")) return null;
  const pathPart = href.split(/[?#]/, 1)[0] ?? "";
  if (pathPart === "") return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    return null;
  }
  const segments = (
    decoded.startsWith("/") ? [] : normalisePath(dir).split("/")
  ).filter(Boolean);
  for (const segment of decoded.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return null;
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  if (!segments.length) return null;
  return joinPath(dir.startsWith("/") ? "/" : "", segments.join("/"));
}

/** A complete, self-contained document for the rendered view of Markdown. */
export async function renderMarkdownDocument(
  text: string,
  title: string,
  images: ImageSource,
  renderMermaid?: (source: string) => Promise<string>,
): Promise<string> {
  const renderer = new marked.Renderer();
  const defaultLink = renderer.link.bind(renderer);
  renderer.link = (token) => {
    const href = token.href ?? "";
    // Fragments stay in the page; web links open in a new tab; anything else
    // (relative paths, javascript:, data:) has nowhere safe to go.
    if (href.startsWith("#")) return defaultLink(token);
    if (/^https?:\/\//i.test(href)) {
      const html = defaultLink(token);
      return html.replace(
        /^<a /,
        '<a target="_blank" rel="noopener noreferrer" ',
      );
    }
    return `<span>${renderer.parser.parseInline(token.tokens)}</span>`;
  };
  const imageUrl = (href: string): string | null => {
    const relative = resolveRelative(images.dir, href);
    if (relative)
      return `${images.apiBase}/files/download?path=${encodeURIComponent(relative)}&inline=1`;
    return /^data:image\//i.test(href) ? href : null;
  };
  // Inline `<img>` tags get the same treatment; the policy blocks whatever
  // is left pointing elsewhere.
  renderer.code = (token) =>
    `<pre><code${token.lang ? ` class="language-${escapeHtml(token.lang)}"` : ""}>${escapeHtml(token.text)}</code></pre>\n`;
  renderer.html = ({ text: html }) =>
    html.replace(
      /(<img\b[^>]*?\ssrc=)(["'])(.*?)\2/gi,
      (match, lead: string, quote: string, src: string) => {
        const url = imageUrl(src);
        return url ? `${lead}${quote}${escapeHtml(url)}${quote}` : match;
      },
    );
  renderer.image = ({ href, text: alt, title: imageTitle }) => {
    const src = imageUrl(href ?? "");
    if (!src) return escapeHtml(alt);
    const titleAttr = imageTitle ? ` title="${escapeHtml(imageTitle)}"` : "";
    return `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}"${titleAttr}>`;
  };
  // Sanitize before lexing: Marked can split an inline SVG into multiple HTML
  // tokens, so token-level sanitizing alone cannot safely cover the whole SVG.
  const safeText = text.replace(
    /<svg\b[\s\S]*?<\/svg\s*>/gi,
    (svg) => sanitizeSvg(svg),
  );
  const tokens = marked.lexer(safeText, { gfm: true });
  if (renderMermaid) {
    const mermaidTokens: Array<{ lang?: string | null; text: string }> = [];
    marked.walkTokens(tokens, (token) => {
      if (token.type === "code" && token.lang?.trim().toLowerCase() === "mermaid")
        mermaidTokens.push(token as { lang?: string | null; text: string });
    });
    for (const token of mermaidTokens) {
      try {
        const svg = await renderMermaid(token.text);
        Object.assign(token, { type: "html", text: svg, block: true, pre: false });
      } catch {
        // Invalid Mermaid stays readable as escaped source.
      }
    }
  }
  const body = marked.parser(tokens, { gfm: true, renderer });
  const origin = new URL(images.apiBase).origin;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">${cspMeta(`${origin} data:`)}<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>${RENDERED_CSS}</style></head><body>${body}</body></html>`;
}
