// Bundles every Lambda handler into one file, so a CDK app uploads the Twilio
// SDK once however many of these constructs it uses. The AWS SDK is left out:
// the Lambda Node.js runtime provides it.
import { build } from "esbuild";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

rmSync("assets", { recursive: true, force: true });
mkdirSync("assets");

const { metafile } = await build({
  entryPoints: ["handlers/index.ts"],
  outfile: "assets/handlers/index.js",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  minify: true,
  legalComments: "none",
  external: ["@aws-sdk/*"],
  metafile: true,
});

// The bundle is a copy of these packages, so it ships their licenses.
// Packages spell these names many ways (delayed-stream has `License` and
// `Readme.md`), and only a case-sensitive file system, as on CI, tells them apart.
const fileLike = (dir, pattern) => {
  const name = readdirSync(dir).find((f) => pattern.test(f));
  return name && join(dir, name);
};

const packages = new Map();
for (const input of Object.keys(metafile.inputs)) {
  const match = input.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
  if (!match || packages.has(match[1])) continue;
  const { name, version } = JSON.parse(readFileSync(join(match[1], "package.json"), "utf8"));
  const file = fileLike(match[1], /^licen[cs]e(\.(md|txt))?$/i);
  // A few packages (agent-base, https-proxy-agent) keep it at the end of their README.
  const text = file
    ? readFileSync(file, "utf8")
    : readFileSync(fileLike(match[1], /^readme\.md$/i), "utf8")
        .split(/^#*\s*License\s*$/m)[1]
        ?.replace(/^\s*[-=]+\s*$/m, ""); // a setext heading's underline
  if (!text?.trim()) throw new Error(`${name} has no license text to ship`);
  packages.set(match[1], `${name}@${version}\n\n${text.trim()}\n`);
}
const notices = [...packages.values()].sort().join(`\n${"-".repeat(72)}\n\n`);
// Next to the bundle, so the notices ship in the Lambda code as well as on npm.
writeFileSync(
  "assets/handlers/THIRD-PARTY-LICENSES.txt",
  `index.js contains code from these packages.\n\n${notices}`,
);
console.log(`bundled ${packages.size} packages into assets/handlers/index.js`);
