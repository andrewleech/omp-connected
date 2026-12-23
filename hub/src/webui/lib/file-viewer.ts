import mermaid from "mermaid";
// The file viewer shows rendered Markdown, HTML or PDF, or raw text.

import { GlobalWorkerOptions, TextLayer, getDocument } from "pdfjs-dist";
import type {
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
  RenderTask,
} from "pdfjs-dist";
import { button, el } from "./dom";
import {
  type ViewKind,
  decodeText,
  directFileUrl,
  renderMarkdownDocument,
  resolveRelative,
  viewKind,
} from "./file-view";
let markdownMermaidRenderId = 0;

async function renderMarkdownMermaid(source: string): Promise<string> {
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    theme: "dark",
  });
  const { svg } = await mermaid.render(
    `markdown-mermaid-${++markdownMermaidRenderId}`,
    source,
  );
  return svg;
}

export interface ViewTarget {
  /** File name, shown in the title. */
  name: string;
  /** Path relative to the session root. */
  path: string;
  /** Absolute URL prefix of the session's file API, with no trailing slash. */
  apiBase: string;
  /** Public hub origin, outside the installed PWA origin. */
  publicOrigin: Promise<string | null>;
}
/** Map static relative resource references to the session file API. */
function renderHtmlDocument(
  text: string,
  apiBase: string,
  filePath: string,
  dir: string,
): string {
  const document = new DOMParser().parseFromString(text, "text/html");
  for (const anchor of document.querySelectorAll("a[href]")) {
    const href = anchor.getAttribute("href");
    if (!href || !href.includes("#")) continue;
    const path = resolveRelative(dir, href);
    if (path === filePath) {
      anchor.setAttribute("href", href.slice(href.indexOf("#")));
    }
  }
  for (const element of document.querySelectorAll(
    "script[src], img[src], link[href], audio[src], video[src], source[src], video[poster]",
  )) {
    for (const attribute of ["src", "href", "poster"]) {
      const value = element.getAttribute(attribute);
      if (!value || value.startsWith("/") || value.includes("?")) continue;
      const path = resolveRelative(dir, value);
      if (path) {
        const fragment = value.includes("#")
          ? value.slice(value.indexOf("#"))
          : "";
        element.setAttribute(
          attribute,
          `${apiBase}/files/download?path=${encodeURIComponent(path)}&inline=1${fragment}`,
        );
      }
    }
  }
  const fragmentNavigation = document.createElement("script");
  fragmentNavigation.textContent = `document.addEventListener("click", event => {
    const link = event.target instanceof Element ? event.target.closest("a[href^='#']") : null;
    if (!link) return;
    const target = document.getElementById(decodeURIComponent(link.hash.slice(1)));
    if (!target) return;
    event.preventDefault();
    target.scrollIntoView();
  });`;
  document.body.append(fragmentNavigation);
  return `<!doctype html>${document.documentElement.outerHTML}`;
}

type Mode = "rendered" | "raw";

export class FileViewer {
  readonly #dialog: HTMLDialogElement;
  readonly #title: HTMLElement;
  readonly #modes: HTMLElement;
  readonly #renderedButton: HTMLButtonElement;
  readonly #rawButton: HTMLButtonElement;
  readonly #renderedDownload: HTMLAnchorElement;
  #renderedUrl: string | null = null;
  readonly #openInNewWindow: HTMLAnchorElement;
  readonly #download: HTMLAnchorElement;
  readonly #body: HTMLElement;
  readonly #status: HTMLElement;
  readonly #raw: HTMLElement;
  readonly #frame: HTMLIFrameElement;
  readonly #pdf: HTMLElement;
  readonly #pdfZoom: HTMLElement;
  readonly #pdfZoomOut: HTMLButtonElement;
  readonly #pdfFitWidth: HTMLButtonElement;
  readonly #pdfZoomIn: HTMLButtonElement;
  #pdfTask: PDFDocumentLoadingTask | null = null;
  #pdfDocument: PDFDocumentProxy | null = null;
  readonly #textLayers = new Set<TextLayer>();
  readonly #renderTasks = new Set<RenderTask>();
  #pdfScale = 2 / 3;
  #pdfRenderId = 0;
  readonly #pointers = new Map<number, { x: number; y: number }>();
  #pinchStart: { distance: number; scale: number } | null = null;
  #pendingPdfScale: number | null = null;
  #zoomTimer: number | null = null;
  #abort: AbortController | null = null;
  #kind: ViewKind = "text";
  /** `standalone`: the viewer fills a browser tab of its own, with no close. */
  constructor(standalone = false) {
    this.#dialog = el("dialog", {
      className: "file-viewer",
    }) as HTMLDialogElement;
    this.#dialog.dataset.fileViewer = "";
    if (standalone) {
      this.#dialog.classList.add("standalone");
      this.#dialog.addEventListener("cancel", (event) =>
        event.preventDefault(),
      );
    }
    this.#dialog.setAttribute("aria-labelledby", "file-viewer-title");
    this.#title = el("h2", { className: "file-viewer-title" });
    this.#title.id = "file-viewer-title";
    this.#renderedButton = button("Rendered", "small");
    this.#rawButton = button("Raw", "small");
    this.#renderedButton.addEventListener("click", () =>
      this.#setMode("rendered"),
    );
    this.#rawButton.addEventListener("click", () => this.#setMode("raw"));
    this.#modes = el("span", { className: "file-viewer-modes" });
    this.#modes.setAttribute("role", "group");
    this.#modes.setAttribute("aria-label", "View as");
    this.#modes.append(this.#renderedButton, this.#rawButton);
    this.#openInNewWindow = document.createElement("a");
    this.#openInNewWindow.hidden = true;
    this.#openInNewWindow.className = "file-viewer-open";
    this.#openInNewWindow.textContent = "Open in browser";
    this.#openInNewWindow.target = "_blank";
    this.#openInNewWindow.rel = "noopener";
    this.#openInNewWindow.setAttribute(
      "aria-label",
      "Open file in a browser tab",
    );
    this.#download = document.createElement("a");
    this.#renderedDownload = document.createElement("a");
    this.#renderedDownload.className = "file-viewer-download";
    this.#renderedDownload.textContent = "Download rendered HTML";
    this.#renderedDownload.hidden = true;
    this.#renderedDownload.setAttribute("aria-label", "Download rendered HTML");
    this.#download.className = "file-viewer-download";
    this.#download.textContent = "Download";
    const close = button("Close", "small");
    close.addEventListener("click", () => this.#dialog.close());
    close.hidden = standalone;
    const header = el("header", { className: "file-viewer-header" });
    header.append(
      this.#title,
      this.#modes,
      this.#openInNewWindow,
      this.#download,
      this.#renderedDownload,
      close,
    );

    this.#status = el("p", { className: "file-viewer-status" });
    this.#raw = el("pre", { className: "file-viewer-raw" });
    this.#raw.tabIndex = 0;
    this.#frame = document.createElement("iframe");
    this.#frame.className = "file-viewer-frame";
    this.#frame.title = "Rendered file";
    this.#frame.referrerPolicy = "no-referrer";
    // The sandbox never permits forms, popups or same-origin access.
    this.#frame.setAttribute("sandbox", "");
    this.#frame.allow = "clipboard-write *";
    this.#pdf = el("div", { className: "file-viewer-pdf" });
    this.#pdf.setAttribute("aria-label", "PDF pages");
    this.#pdf.hidden = true;
    this.#pdfZoom = el("span", { className: "file-viewer-pdf-zoom" });
    this.#pdfZoom.setAttribute("role", "group");
    this.#pdfZoom.setAttribute("aria-label", "PDF zoom");
    this.#pdfZoomOut = button("Zoom out", "small");
    this.#pdfZoomOut.setAttribute("aria-label", "Zoom out");
    this.#pdfFitWidth = button("Fit width", "small");
    this.#pdfFitWidth.setAttribute("aria-label", "Fit width");
    this.#pdfZoomIn = button("Zoom in", "small");
    this.#pdfZoomIn.setAttribute("aria-label", "Zoom in");
    this.#pdfZoom.append(this.#pdfZoomOut, this.#pdfFitWidth, this.#pdfZoomIn);
    this.#modes.after(this.#pdfZoom);
    this.#pdfZoomOut.addEventListener("click", () =>
      this.#changePdfScale(1 / 1.25),
    );
    this.#pdfFitWidth.addEventListener("click", () =>
      this.#changePdfScale(1, true),
    );
    this.#pdfZoomIn.addEventListener("click", () => this.#changePdfScale(1.25));
    this.#pdf.addEventListener("pointerdown", (event) => {
      if (event.pointerType !== "touch") return;
      this.#pointers.set(event.pointerId, {
        x: event.clientX,
        y: event.clientY,
      });
      this.#updatePinchStart();
    });
    this.#pdf.addEventListener("pointermove", (event) => {
      if (!this.#pointers.has(event.pointerId)) return;
      this.#pointers.set(event.pointerId, {
        x: event.clientX,
        y: event.clientY,
      });
      if (this.#pointers.size < 2 || !this.#pinchStart) return;
      event.preventDefault();
      const distance = this.#pointerDistance();
      if (distance > 0) {
        this.#previewPdfScale(
          this.#limitPdfScale(
            this.#pinchStart.scale * (distance / this.#pinchStart.distance),
          ),
        );
      }
    });
    const endPointer = (event: PointerEvent) => {
      const wasPinching =
        this.#pinchStart !== null && this.#pointers.size === 2;
      this.#pointers.delete(event.pointerId);
      if (
        wasPinching &&
        this.#pointers.size < 2 &&
        this.#pendingPdfScale !== null
      ) {
        this.#commitPdfScale(this.#pendingPdfScale);
      }
      this.#updatePinchStart();
    };
    this.#pdf.addEventListener("pointerup", endPointer);
    this.#pdf.addEventListener("pointercancel", endPointer);
    this.#pdf.addEventListener(
      "wheel",
      (event) => {
        if (!event.ctrlKey) return;
        event.preventDefault();
        this.#schedulePdfScale(Math.exp(-event.deltaY * 0.01));
      },
      { passive: false },
    );
    this.#raw.hidden = true;
    this.#frame.hidden = true;
    this.#status.hidden = true;
    this.#body = el("div", { className: "file-viewer-body" });
    this.#body.append(this.#status, this.#raw, this.#frame, this.#pdf);
    this.#dialog.append(header, this.#body);
    this.#dialog.addEventListener("close", () => {
      this.#abort?.abort();
      this.#abort = null;
      this.#clearPdf();
      this.#clearRenderedDownload();
      this.#openInNewWindow.removeAttribute("href");
      this.#openInNewWindow.hidden = true;
      this.#frame.removeAttribute("srcdoc");
      this.#raw.textContent = "";
    });
    document.body.append(this.#dialog);
  }

  /** Opens the file and renders its supported view. */
  async open(target: ViewTarget): Promise<void> {
    this.#abort?.abort();
    this.#clearPdf();
    const abort = new AbortController();
    this.#abort = abort;
    const downloadUrl = `${target.apiBase}/files/download?path=${encodeURIComponent(target.path)}`;

    this.#title.textContent = target.name;
    this.#download.href = downloadUrl;
    this.#download.download = target.name;
    this.#kind = viewKind(target.name);
    this.#modes.hidden = this.#kind === "text" || this.#kind === "pdf";
    this.#pdfZoom.hidden = this.#kind !== "pdf";
    this.#raw.textContent = "";
    this.#frame.removeAttribute("srcdoc");
    this.#pdf.replaceChildren();
    this.#frame.setAttribute(
      "sandbox",
      this.#kind === "html" ? "allow-scripts" : "",
    );
    this.#showStatus("Loading…");
    this.#rawButton.textContent = this.#kind === "html" ? "Source" : "Raw";
    if (!this.#dialog.open) this.#dialog.showModal();

    let bytes: ArrayBuffer;
    try {
      const response = await fetch(downloadUrl, { signal: abort.signal });
      if (!response.ok) {
        const detail = await response
          .json()
          .then((body: { error?: string }) => body.error)
          .catch(() => undefined);
        throw new Error(detail ?? `HTTP ${response.status}`);
      }
      bytes = await response.arrayBuffer();
    } catch (error) {
      if (abort.signal.aborted) return;
      this.#showStatus(
        `Could not open ${target.name}: ${(error as Error).message}`,
      );
      return;
    }
    if (abort.signal.aborted) return;
    if (this.#kind === "pdf") {
      await this.#renderPdf(bytes, target.name, abort.signal);
    } else {
      const text = decodeText(bytes);
      if (text === null) {
        this.#dialog.close();
        this.#startDownload(downloadUrl, target.name);
        return;
      }

      this.#raw.textContent = text;
      const dir = target.path.includes("/")
        ? target.path.slice(0, target.path.lastIndexOf("/")) || "/"
        : "";
      if (this.#kind === "markdown") {
        this.#frame.srcdoc = await renderMarkdownDocument(
          text,
          target.name,
          { apiBase: target.apiBase, dir },
          renderMarkdownMermaid,
        );
      } else if (this.#kind === "html") {
        this.#frame.srcdoc = renderHtmlDocument(
          text,
          target.apiBase,
          target.path,
          dir,
        );
      }
      this.#setRenderedDownload(target.name);
      this.#setMode(this.#kind === "text" ? "raw" : "rendered");
    }
    const origin = await target.publicOrigin;
    if (abort.signal.aborted) return;
    if (!origin) return;
    this.#openInNewWindow.href = directFileUrl(
      target.apiBase,
      origin,
      target.path,
    );
    this.#openInNewWindow.hidden = false;
  }

  async #renderPdf(
    bytes: ArrayBuffer,
    name: string,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
      const task = getDocument({ data: new Uint8Array(bytes) });
      this.#pdfTask = task;
      const pdfDocument = await task.promise;
      this.#pdfDocument = pdfDocument;
      this.#pdfZoom.hidden = false;
      this.#status.hidden = true;
      this.#pdf.hidden = false;
      await this.#renderPdfPages(name, signal);
    } catch (error) {
      if (signal.aborted) return;
      this.#showStatus(`Could not render ${name}: ${(error as Error).message}`);
      this.#clearPdf();
    }
  }

  async #renderPdfPages(name: string, signal: AbortSignal): Promise<void> {
    const pdfDocument = this.#pdfDocument;
    if (!pdfDocument) return;
    const renderId = ++this.#pdfRenderId;
    this.#cancelPdfRendering();
    this.#pdf.replaceChildren();
    try {
      for (
        let pageNumber = 1;
        pageNumber <= pdfDocument.numPages;
        pageNumber++
      ) {
        const page = await pdfDocument.getPage(pageNumber);
        if (signal.aborted || renderId !== this.#pdfRenderId) return;
        const unitViewport = page.getViewport({ scale: 1 });
        const style = getComputedStyle(this.#pdf);
        const availableWidth =
          this.#pdf.clientWidth -
          Number.parseFloat(style.paddingLeft) -
          Number.parseFloat(style.paddingRight);
        const fitScale =
          availableWidth > 0 ? availableWidth / unitViewport.width : 1;
        const viewport = page.getViewport({ scale: fitScale * this.#pdfScale });
        const pageElement = globalThis.document.createElement("div");
        pageElement.className = "file-viewer-pdf-page";
        pageElement.style.width = `${viewport.width}px`;
        pageElement.style.height = `${viewport.height}px`;
        pageElement.style.setProperty(
          "--total-scale-factor",
          String(viewport.scale),
        );
        const canvas = globalThis.document.createElement("canvas");
        canvas.className = "file-viewer-pdf-canvas";
        const outputScale = Math.min(globalThis.devicePixelRatio || 1, 2);
        canvas.width = Math.ceil(viewport.width * outputScale);
        canvas.height = Math.ceil(viewport.height * outputScale);
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;
        canvas.setAttribute("aria-label", `${name}, page ${pageNumber}`);
        const textLayerElement = globalThis.document.createElement("div");
        textLayerElement.className = "textLayer";
        pageElement.append(canvas, textLayerElement);
        this.#pdf.append(pageElement);
        const canvasContext = canvas.getContext("2d");
        if (!canvasContext) throw new Error("Canvas rendering is unavailable");
        const renderTask = page.render({
          canvas,
          canvasContext,
          viewport,
          transform:
            outputScale === 1 ? undefined : [outputScale, 0, 0, outputScale, 0, 0],
        });
        this.#renderTasks.add(renderTask);
        try {
          await renderTask.promise;
        } finally {
          this.#renderTasks.delete(renderTask);
        }
        if (signal.aborted || renderId !== this.#pdfRenderId) return;
        const textLayer = new TextLayer({
          textContentSource: page.streamTextContent(),
          container: textLayerElement,
          viewport,
        });
        this.#textLayers.add(textLayer);
        try {
          await textLayer.render();
        } finally {
          this.#textLayers.delete(textLayer);
        }
        if (signal.aborted || renderId !== this.#pdfRenderId) return;
      }
    } catch (error) {
      if (signal.aborted || renderId !== this.#pdfRenderId) return;
      this.#showStatus(`Could not render ${name}: ${(error as Error).message}`);
      this.#clearPdf();
    }
  }

  #changePdfScale(factor: number, fitWidth = false): void {
    if (!this.#pdfDocument) return;
    const baseScale = this.#pendingPdfScale ?? this.#pdfScale;
    this.#commitPdfScale(
      fitWidth ? 1 : this.#limitPdfScale(baseScale * factor),
    );
  }

  #schedulePdfScale(factor: number): void {
    if (!this.#pdfDocument) return;
    const baseScale = this.#pendingPdfScale ?? this.#pdfScale;
    const scale = this.#limitPdfScale(baseScale * factor);
    this.#previewPdfScale(scale);
    if (this.#zoomTimer !== null) clearTimeout(this.#zoomTimer);
    this.#zoomTimer = window.setTimeout(() => this.#commitPdfScale(scale), 120);
  }

  #previewPdfScale(scale: number): void {
    this.#pendingPdfScale = scale;
    const ratio = scale / this.#pdfScale;
    for (const page of this.#pdf.querySelectorAll<HTMLElement>(
      ".file-viewer-pdf-page",
    )) {
      page.style.transform = `scale(${ratio})`;
    }
  }

  #clearPdf(): void {
    this.#pdfRenderId++;
    this.#cancelPdfRendering();
    if (this.#zoomTimer !== null) clearTimeout(this.#zoomTimer);
    this.#zoomTimer = null;
    this.#pendingPdfScale = null;
    const task = this.#pdfTask;
    this.#pdfTask = null;
    this.#pdfDocument = null;
    this.#pdfScale = 2 / 3;
    this.#pointers.clear();
    this.#pinchStart = null;
    this.#pdf.replaceChildren();
    this.#pdf.hidden = true;
    this.#pdfZoom.hidden = true;
    if (task) void task.destroy();
  }

  close(): void {
    this.#abort?.abort();
    if (this.#dialog.open) this.#dialog.close();
    else this.#clearPdf();
  }

  #commitPdfScale(scale: number): void {
    if (!this.#pdfDocument) return;
    if (this.#zoomTimer !== null) clearTimeout(this.#zoomTimer);
    this.#zoomTimer = null;
    this.#pendingPdfScale = null;
    this.#pdfScale = scale;
    for (const page of this.#pdf.querySelectorAll<HTMLElement>(
      ".file-viewer-pdf-page",
    )) {
      page.style.removeProperty("transform");
    }
    const signal = this.#abort?.signal;
    if (signal)
      void this.#renderPdfPages(this.#title.textContent ?? "PDF", signal);
  }

  #limitPdfScale(scale: number): number {
    return Math.max(0.25, Math.min(4, scale));
  }

  #pointerDistance(): number {
    const [first, second] = this.#pointers.values();
    return first && second
      ? Math.hypot(first.x - second.x, first.y - second.y)
      : 0;
  }

  #updatePinchStart(): void {
    this.#pinchStart =
      this.#pointers.size === 2
        ? { distance: this.#pointerDistance(), scale: this.#pdfScale }
        : null;
  }

  #cancelPdfRendering(): void {
    for (const renderTask of this.#renderTasks) renderTask.cancel();
    this.#renderTasks.clear();
    for (const textLayer of this.#textLayers) textLayer.cancel();
    this.#textLayers.clear();
  }

  #setMode(mode: Mode): void {
    this.#status.hidden = true;
    this.#raw.hidden = mode !== "raw";
    this.#frame.hidden = mode !== "rendered";
    this.#renderedButton.setAttribute(
      "aria-pressed",
      String(mode === "rendered"),
    );
    this.#rawButton.setAttribute("aria-pressed", String(mode === "raw"));
    this.#renderedButton.classList.toggle("active", mode === "rendered");
    this.#rawButton.classList.toggle("active", mode === "raw");
    this.#renderedDownload.hidden = mode !== "rendered" || !this.#renderedUrl;
  }

  #showStatus(message: string): void {
    this.#openInNewWindow.removeAttribute("href");
    this.#openInNewWindow.hidden = true;
    this.#status.textContent = message;
    this.#status.hidden = false;
    this.#raw.hidden = true;
    this.#frame.hidden = true;
    this.#pdf.hidden = true;
    this.#pdfZoom.hidden = true;
  }

  #setRenderedDownload(name: string): void {
    this.#clearRenderedDownload();
    if (!this.#frame.srcdoc) return;
    this.#renderedUrl = URL.createObjectURL(
      new Blob([this.#frame.srcdoc], { type: "text/html;charset=utf-8" }),
    );
    this.#renderedDownload.href = this.#renderedUrl;
    this.#renderedDownload.download = `${name}.html`;
    this.#renderedDownload.hidden = false;
  }

  #clearRenderedDownload(): void {
    this.#renderedDownload.hidden = true;
    this.#renderedDownload.removeAttribute("href");
    if (this.#renderedUrl) URL.revokeObjectURL(this.#renderedUrl);
    this.#renderedUrl = null;
  }

  #startDownload(url: string, name: string): void {
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
  }
}
