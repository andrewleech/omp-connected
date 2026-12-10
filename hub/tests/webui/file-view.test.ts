import { describe, expect, test } from "bun:test";
import {
  MAX_VIEW_BYTES,
  decodeText,
  directFileUrl,
  opensInViewer,
  renderMarkdownDocument,
  resolveRelative,
  viewKind,
} from "../../src/webui/lib/file-view";
import { isPreviewableImage } from "../../src/webui/lib/file-paths";

const images = {
  apiBase: "https://hub.test/api/hosts/h/sessions/s",
  dir: "docs",
};

describe("which files open in the viewer", () => {
  test("text and scripts open up to 10 MiB, while other binaries and larger files do not", () => {
    expect(opensInViewer("README.md", 100)).toBe(true);
    expect(opensInViewer("run.sh", 100)).toBe(true);
    expect(opensInViewer("LICENSE", 100)).toBe(true);
    expect(opensInViewer(".gitignore", 100)).toBe(true);
    expect(opensInViewer("photo.PNG", 100)).toBe(false);
    expect(opensInViewer("diagram.SVG", 100)).toBe(false);
    expect(opensInViewer("firmware.uf2", 100)).toBe(false);
    expect(opensInViewer("report.PDF", 100)).toBe(true);
    expect(opensInViewer("report.pdf", MAX_VIEW_BYTES)).toBe(true);
    expect(opensInViewer("report.pdf", MAX_VIEW_BYTES + 1)).toBe(false);
    expect(opensInViewer("review.html", 2.8 * 1024 * 1024)).toBe(true);
    expect(opensInViewer("log.txt", MAX_VIEW_BYTES)).toBe(true);
    expect(opensInViewer("log.txt", MAX_VIEW_BYTES + 1)).toBe(false);
  });

  test("Markdown, HTML and PDF have rendered forms", () => {
    expect(viewKind("a.md")).toBe("markdown");
    expect(viewKind("A.MARKDOWN")).toBe("markdown");
    expect(viewKind("page.htm")).toBe("html");
    expect(viewKind("run.sh")).toBe("text");
    expect(viewKind("report.PDF")).toBe("pdf");
    expect(viewKind("LICENSE")).toBe("text");
  });
});

describe("Files pane image previews", () => {
  test("supports SVG alongside raster image formats", () => {
    expect(isPreviewableImage("diagram.svg")).toBe(true);
    expect(isPreviewableImage("diagram.SVG")).toBe(true);
    expect(isPreviewableImage("photo.png")).toBe(true);
    expect(isPreviewableImage("notes.txt")).toBe(false);
  });
});

describe("direct file URLs", () => {
  test("keeps the session API path but uses the public hub origin", () => {
    expect(
      directFileUrl(
        "https://pwa.test/api/hosts/h/sessions/instance-1",
        "https://hub.test:4816",
        "reports/owner review.html",
      ),
    ).toBe(
      "https://hub.test:4816/?filePreview=%2Fapi%2Fhosts%2Fh%2Fsessions%2Finstance-1&path=reports%2Fowner+review.html",
    );
  });
});

describe("decodeText", () => {
  test("accepts UTF-8 and rejects NUL bytes and invalid sequences", () => {
    expect(decodeText(new TextEncoder().encode("héllo ✓").buffer)).toBe(
      "héllo ✓",
    );
    expect(decodeText(new Uint8Array([104, 0, 105]).buffer)).toBeNull();
    expect(decodeText(new Uint8Array([0xff, 0xfe, 0x41]).buffer)).toBeNull();
    expect(decodeText(new ArrayBuffer(0))).toBe("");
  });
});

describe("resolveRelative", () => {
  test("resolves against the directory and refuses to leave the session root", () => {
    expect(resolveRelative("docs", "img/a.png")).toBe("docs/img/a.png");
    expect(resolveRelative("docs", "../a.png")).toBe("a.png");
    expect(resolveRelative("docs", "./a%20b.png?x=1#y")).toBe("docs/a b.png");
    expect(resolveRelative("docs", "/top.png")).toBe("top.png");
    expect(resolveRelative("docs", "../../a.png")).toBeNull();
    expect(resolveRelative("", "../a.png")).toBeNull();
    expect(resolveRelative("docs", "https://x.test/a.png")).toBeNull();
    expect(resolveRelative("docs", "//x.test/a.png")).toBeNull();
    expect(resolveRelative("docs", "#frag")).toBeNull();
  });
});

describe("renderMarkdownDocument", () => {
  test("renders GitHub-style Markdown and restricts what the document may load", async () => {
    const doc = await renderMarkdownDocument(
      "# T\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```sh\necho hi\n```\n",
      "n.md",
      images,
    );
    expect(doc).toContain("<h1>T</h1>");
    expect(doc).toContain("<table>");
    expect(doc).toContain('<code class="language-sh">echo hi</code>');
    expect(doc).toContain("default-src 'none'");
    expect(doc).toContain("img-src https://hub.test data:");
    expect(doc).not.toContain("max-width: 48em");
  });

  test("links: web links open a new tab, fragments stay, everything else is inert", async () => {
    const doc = await renderMarkdownDocument(
      "[w](https://e.test) [f](#top) [r](other.md) [j](javascript:alert(1))",
      "n.md",
      images,
    );
    expect(doc).toContain(
      '<a target="_blank" rel="noopener noreferrer" href="https://e.test">w</a>',
    );
    expect(doc).toContain('<a href="#top">f</a>');
    expect(doc).not.toContain('href="other.md"');
    expect(doc).not.toContain("javascript:");
  });

  test("relative images load through the session file API; remote ones are dropped", async () => {
    const doc = await renderMarkdownDocument(
      "![a](pics/a.png) ![r](https://e.test/r.png)",
      "n.md",
      images,
    );
    expect(doc).toContain(
      'src="https://hub.test/api/hosts/h/sessions/s/files/download?path=docs%2Fpics%2Fa.png&amp;inline=1"',
    );
    expect(doc).not.toContain("e.test/r.png");
  });

  test("an inline <img> tag's relative src goes through the file API too", async () => {
    const doc = await renderMarkdownDocument(
      '<p align="center"><img src="../logo.png" alt="logo" width="80"></p>',
      "n.md",
      images,
    );
    expect(doc).toContain(
      'src="https://hub.test/api/hosts/h/sessions/s/files/download?path=logo.png&amp;inline=1"',
    );
  });

  test("referenced SVG images use the session file API", async () => {
    const doc = await renderMarkdownDocument("![diagram](images/diagram.svg)", "n.md", images);
    expect(doc).toContain(
      'src="https://hub.test/api/hosts/h/sessions/s/files/download?path=docs%2Fimages%2Fdiagram.svg&amp;inline=1"',
    );
  });

  test("embedded SVG is restricted to inert markup", async () => {
    const doc = await renderMarkdownDocument(
      '<svg onload="alert(1)" viewBox="0 0 10 10"><script>alert(1)</script><rect width="10" height="10" onclick="alert(2)"/></svg>',
      "n.md",
      images,
    );
    expect(doc).toContain('<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>');
    expect(doc).not.toContain("<script>");
    expect(doc).not.toContain("onload");
    expect(doc).not.toContain("onclick");
  });
  test("renders Mermaid flowcharts and sequence diagrams before synchronous Marked parsing", async () => {
    const doc = await renderMarkdownDocument(
      "```js\nconst value = 1;\n```\n\n```mermaid\nflowchart TD\n  A --> B\n```\n\n```mermaid\nsequenceDiagram\n  Alice->>Bob: Hello\n```",
      "n.md",
      images,
      async (source) => {
        await Promise.resolve();
        return `<svg><text>${source.includes("flowchart TD") ? "flowchart" : "sequence"} rendered</text></svg>`;
      },
    );
    expect(doc).toContain('<code class="language-js">const value = 1;</code>');
    expect(doc).toContain("<svg><text>flowchart rendered</text></svg>");
    expect(doc).toContain("<svg><text>sequence rendered</text></svg>");
    const fallback = await renderMarkdownDocument(
      "```mermaid\n<svg onload=alert(1)>\n```",
      "n.md",
      images,
      async () => {
        throw new Error("invalid diagram");
      },
    );
    expect(fallback).toContain("&lt;svg onload=alert(1)&gt;");
  });
  test("keeps Mermaid source readable when no browser renderer is supplied", async () => {
    const doc = await renderMarkdownDocument(
      "```mermaid\nflowchart TD\n  A[Start] --> B[Done]\n```",
      "n.md",
      images,
    );
    expect(doc).toContain('<code class="language-mermaid">flowchart TD');
  });

});
