// Bundles the fleet dashboard shell (plain TS, no framework) into a single
// browser-ready JS file with a content-hash filename, and copies index.html
// alongside it with the script src rewritten. Run build-vendor-collab.sh
// separately for the guest client under collab/.
import { $ } from "bun";

const root = new URL("..", import.meta.url).pathname;
const dist = `${root}dist/webui`;

await $`mkdir -p ${dist}`;
// Clean old hashed bundles
for (const f of new Bun.Glob("{app,share}.*.{js,css}").scanSync(dist))
  await $`rm -f ${dist}/${f}`;
await $`rm -f ${dist}/index.html ${dist}/share.html`;
// Build with content hash in the filename
const result = await Bun.build({
  entrypoints: [`${root}src/webui/app.ts`],
  outdir: dist,
  splitting: true,
  naming: {
    entry: "app.[hash].[ext]",
    chunk: "app.[hash].[ext]",
    asset: "app.[hash].[ext]",
  },
  minify: false,
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
const entryOutput = result.outputs.find(
  (output) => output.kind === "entry-point" && output.path.endsWith(".js"),
);
if (!entryOutput)
  throw new Error("Web UI build did not emit an app entry point");
const outName = entryOutput.path.split("/").pop() ?? "";
const cssName = result.outputs
  .find((output) => output.kind === "asset" && output.path.endsWith(".css"))
  ?.path.split("/")
  .pop();
// Rewrite the script and stylesheet links in index.html.
let html = await Bun.file(`${root}src/webui/index.html`).text();
html = html.replace(/src="\/app[^"]*\.js"/, `src="/${outName}"`);
if (cssName)
  html = html.replace(
    "</head>",
    `  <link rel="stylesheet" href="/${cssName}">\n</head>`,
  );
await Bun.write(`${dist}/index.html`, html);
// Standalone single-session page served at /s/
const share = await Bun.build({
  entrypoints: [`${root}src/webui/share.ts`],
  outdir: dist,
  naming: "share.[hash].js",
  minify: false,
});
if (!share.success) {
  for (const log of share.logs) console.error(log);
  process.exit(1);
}
const shareName = share.outputs[0].path.split("/").pop() ?? "";
const shareHtml = (
  await Bun.file(`${root}src/webui/share.html`).text()
).replace('src="/share.js"', `src="/${shareName}"`);
await Bun.write(`${dist}/share.html`, shareHtml);
// PDF.js uses a module worker. Keep its URL stable so the bundled viewer can
// load it from the same origin without a CDN.
await $`cp ${root}node_modules/pdfjs-dist/build/pdf.worker.min.mjs ${dist}/pdf.worker.min.mjs`;
// Copy static assets
await $`cp ${root}src/webui/favicon.ico ${root}src/webui/favicon-32x32.png ${root}src/webui/favicon-180x180.png ${dist}/`;
// PWA: manifest, icons (see render-icons.ts), offline page, service worker
await $`cp ${root}src/webui/manifest.webmanifest ${root}src/webui/icon.svg ${root}src/webui/icon-192.png ${root}src/webui/icon-512.png ${root}src/webui/icon-maskable-512.png ${root}src/webui/offline.html ${dist}/`;
// The worker must change whenever offline.html does, or installed clients
// keep serving the old cached copy.
const offlineHash = new Bun.CryptoHasher("sha256")
  .update(await Bun.file(`${root}src/webui/offline.html`).arrayBuffer())
  .digest("hex")
  .slice(0, 12);
const sw = await Bun.file(`${root}src/webui/sw.js`).text();
if (!sw.includes("__OFFLINE_HASH__"))
  throw new Error("sw.js is missing its __OFFLINE_HASH__ placeholder");
await Bun.write(
  `${dist}/sw.js`,
  sw.replaceAll("__OFFLINE_HASH__", offlineHash),
);
console.log(
  `Built fleet dashboard shell into dist/webui\n  ${outName}\n  ${shareName}`,
);
