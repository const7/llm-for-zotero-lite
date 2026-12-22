/**
 * Prepare an incremental update without merging upstream history into Lite.
 * Run from the checkout root after fetching the two commits in LITE.md.
 * No changes are applied without --apply and a successful whole-patch check.
 */
import { Buffer } from "node:buffer";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { format } from "prettier";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { normalizeTestSource } from "./lite-test-names.mjs";

const pin = "LITE_UPSTREAM";
const [revision, flag] = process.argv.slice(2);
if (!revision || revision.startsWith("-") || (flag && flag !== "--apply")) {
  throw new Error("Usage: node scripts/sync-upstream.mjs FETCH_HEAD [--apply]");
}
const previous = readFileSync(pin, "utf8").trim();
if (!/^[0-9a-f]{40}$/.test(previous)) throw new Error("Invalid upstream pin");
const options = { maxBuffer: 128 * 1024 * 1024 };
/** Read an immutable commit or blob without modifying the index. */
function git(...args) {
  return execFileSync("git", args, options);
}
const next = git("rev-parse", "--verify", revision + "^{commit}")
  .toString()
  .trim();
if (next === previous) {
  console.log("Already on upstream snapshot " + next);
  process.exit(0);
}
const stage = mkdtempSync(join(tmpdir(), "lite-update-"));

/** Record only regular files. Refuse symlinks and submodules in new versions. */
function filesAt(commit) {
  const files = new Map();
  for (const line of git("ls-tree", "-rz", commit)
    .toString()
    .split("\0")
    .filter(Boolean)) {
    const tab = line.indexOf("\t");
    const [mode, , hash] = line.slice(0, tab).split(" ");
    const file = line.slice(tab + 1);
    if (
      mode !== "100644" ||
      /(^|\/)(\.\.?|\.git|node_modules)(\/|$)/.test(file)
    )
      throw new Error("Review special file " + file);
    files.set(file, hash);
  }
  return files;
}

/** Store one side of the patch in a private temporary directory. */
function write(side, file, bytes) {
  const path = join(stage, side, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

const lite = JSON.parse(readFileSync("package.json", "utf8"));
/** Preserve the fork identity around upstream release and dependency changes. */
function manifest(file, bytes) {
  const value = JSON.parse(bytes.toString());
  value.name = lite.name;
  value.version = lite.version;
  if (file === "package-lock.json") {
    value.packages[""].name = lite.name;
    value.packages[""].version = lite.version;
  } else {
    for (const key of [
      "description",
      "author",
      "repository",
      "homepage",
      "bugs",
    ])
      value[key] = lite[key];
    Object.assign(value.config, lite.config);
  }
  return JSON.stringify(value, null, 2) + "\n";
}

const before = filesAt(previous);
const after = filesAt(next);
let changes = 0;
for (const file of new Set([...before.keys(), ...after.keys()])) {
  // Lite maintains its own installation and upgrade instructions
  if (file === "README.md" || before.get(file) === after.get(file)) continue;
  if (file === pin) throw new Error("Upstream conflicts with Lite metadata");
  const source = /\.[cm]?[jt]sx?$/.test(file);
  const local = source && existsSync(file) ? readFileSync(file, "utf8") : "";
  // Reuse the connection only in files already fully routed to Lite.
  const privateOnly =
    local.includes("getPluginDb()") &&
    !/\bZotero\.DB\b/.test(local) &&
    file.startsWith("src/");
  for (const [side, hash] of [
    ["before", before.get(file)],
    ["after", after.get(file)],
  ]) {
    if (!hash) continue;
    let bytes = git("cat-file", "blob", hash);
    if (file === "package.json" || file === "package-lock.json")
      bytes = manifest(file, bytes);
    if (source) {
      let text = normalizeTestSource(file, bytes.toString());
      if (privateOnly) text = text.replace(/\bZotero\.DB\b/g, "getPluginDb()");
      if (privateOnly && !local.includes("declare const Zotero: any;")) {
        text = text.replace(/declare const Zotero: any;\n\n?/, "");
      }
      if (text !== bytes.toString())
        text = await format(text, { filepath: file });
      bytes = Buffer.from(text);
    }
    write(side, file, bytes);
  }
  changes++;
}
write("before", pin, previous + "\n");
write("after", pin, next + "\n");
const diff = spawnSync(
  "git",
  ["diff", "--no-index", "--binary", "--no-renames", "before", "after"],
  { ...options, cwd: stage },
);
if (diff.status !== 1 || !diff.stdout.length)
  throw new Error("Cannot prepare upstream patch");
const patch = join(stage, "update.patch");
writeFileSync(patch, diff.stdout);
console.log(`${changes} upstream files changed. Review ${patch}`);
const check = spawnSync("git", ["apply", "--check", "-p2", patch], {
  stdio: "inherit",
});
if (check.status !== 0) {
  console.error("Overlap with Lite changes. No files were modified.");
  process.exit(1);
}
if (flag === "--apply") {
  git("apply", "-p2", patch);
  console.log(
    "Updated the working tree. Run the Lite checks before packaging.",
  );
} else {
  console.log(
    "Preview passed. Repeat with --apply to update the working tree.",
  );
}
