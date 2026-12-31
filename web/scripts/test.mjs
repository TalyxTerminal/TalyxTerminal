import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const webDir = dirname(dirname(fileURLToPath(import.meta.url)));
const repoRoot = dirname(webDir);
const cli = join(webDir, "node_modules", "vitest", "vitest.mjs");
const selected = process.argv.slice(2);

/** Walk test roots and partition vitest files into pure-logic tests vs real Playwright browser tests
    so concurrent Chromium + Vite dev servers never starve each other or the logic worker pool. */
function partitionTests() {
  const roots = [
    join(webDir, "src"),
    join(repoRoot, "sdk", "ui", "src"),
    join(repoRoot, "modules"),
  ];
  const unit = [];
  const browser = [];
  const walk = dir => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.test\.tsx?$/.test(entry.name)) {
        const rel = relative(webDir, full).replace(/\\/g, "/");
        const text = readFileSync(full, "utf8");
        if (/\bfrom\s+["']playwright["']/.test(text)) browser.push(rel);
        else unit.push(rel);
      }
    }
  };
  for (const root of roots) walk(root);
  unit.sort();
  browser.sort();
  return { unit, browser };
}

// Browser process teardown and Vite dev-server optimization must not compete with the full
// logic worker pool. Targeted runs retain ordinary `npm test -- <path/options>` behavior.
let batches;
if (selected.length) {
  batches = [selected];
} else {
  const { unit, browser } = partitionTests();
  if (browser.length) {
    batches = [
      ...(unit.length ? [unit] : []),
      [...browser, "--no-file-parallelism"],
    ];
  } else {
    batches = [[]];
  }
}

for (const args of batches) {
  const result = spawnSync(process.execPath, [cli, "run", ...args], { cwd: webDir, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status === null ? 1 : result.status);
}
