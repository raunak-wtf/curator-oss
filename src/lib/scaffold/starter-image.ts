import { gzipSync } from "node:zlib";
import { Image } from "@daytona/sdk";
import { composeScaffold } from "./composer";

export function starterImageDirectory(contentHash: string) {
  return `/opt/cognix/starter-${contentHash}`;
}

/** Daytona reuses the image for identical build instructions across independent sandboxes. */
export function createStarterImage() {
  const { files, manifest } = composeScaffold();
  const directory = starterImageDirectory(manifest.contentHash);
  // Only version-controlled starter files enter the image build context.
  const payload = gzipSync(JSON.stringify(files)).toString("base64");
  const unpack = [
    'const fs = require("node:fs"), path = require("node:path");',
    'for (const file of JSON.parse(fs.readFileSync(0, "utf8"))) {',
    'fs.mkdirSync(path.dirname(file.path), { recursive: true });',
    'fs.writeFileSync(file.path, file.content); }',
  ].join(" ");
  return Image.base("node:22-bookworm").runCommands(
    // Shared across scaffold versions. Keep the browser out of application dependencies.
    "npm install --prefix /opt/curator-browser --no-audit --no-fund playwright@1.66.0 && PLAYWRIGHT_BROWSERS_PATH=0 /opt/curator-browser/node_modules/.bin/playwright install --with-deps --only-shell chromium && rm -rf /var/lib/apt/lists/*",
    `mkdir -p ${directory} && cd ${directory} && printf %s '${payload}' | base64 -d | gzip -dc | node -e '${unpack}'`,
    `cd ${directory} && npm ci --include=dev --no-audit --no-fund && npm cache clean --force`,
  );
}
