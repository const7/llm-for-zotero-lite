/** Normalize upstream test references to this fork's configured identity. */
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, extname, posix } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
const { config } = JSON.parse(
  await readFile(join(root, "package.json"), "utf8"),
);
const check = process.argv.includes("--check");
const directories = [
  "test-workflows",
  "test-behavior",
  "test-live",
  "test-isolated",
  "test/helpers",
];
const standaloneFiles = [
  "scripts/measure-chat-memory.mjs",
  "scripts/run-db-upgrade-tests.mjs",
];
const replacements = [
  [/\.LLMForZotero(?![A-Za-z0-9_])/g, `.${config.addonInstance}`],
  [/extensions\.zotero\.llmforzotero(?![A-Za-z0-9_])/g, config.prefsPrefix],
  [
    /extensions\.zotero\.llmForZotero(?![A-Za-z0-9_])/g,
    "extensions.zotero.llmForZoteroLite",
  ],
  [/zotero-llm@github\.com\.yilewang/g, config.addonID],
  [/chrome:\/\/llmforzotero\//g, `chrome://${config.addonRef}/`],
  [/\/scripts\/llmforzotero\.js/g, `/scripts/${config.addonRef}.js`],
];

/** Visit test source files while preserving their upstream layout. */
async function* sourceFiles(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (
      entry.isFile() &&
      [".ts", ".tsx", ".js", ".mjs"].includes(extname(path))
    ) {
      yield path;
    }
  }
}

/** Apply the same test identity mapping on both sides of an upstream diff. */
export function normalizeTestSource(path, original) {
  if (
    !standaloneFiles.includes(path) &&
    !directories.some((dir) => path.startsWith(dir + "/"))
  )
    return original;
  let normalized = original;
  for (const [from, to] of replacements)
    normalized = normalized.replace(from, to);
  // Explicit plugin table literals in upstream workflow fixtures
  if (
    path.startsWith("test-workflows/") &&
    !original.includes("getTestPluginDb")
  ) {
    const sql =
      /\bZotero\.DB(?=\.(?:queryAsync|columnQueryAsync|valueQueryAsync)\(\s*["'`][^"'`]*\bllm_for_zotero_)/g;
    if (normalized.match(sql)) {
      const parent =
        posix.relative(posix.dirname(path), "test-workflows") || ".";
      normalized = normalized.replace(sql, "getTestPluginDb()");
      normalized =
        `import { getTestPluginDb } from "${parent}/helpers/pluginDatabase";\n` +
        normalized;
      if (!normalized.includes("/hostSurfaceBootstrap"))
        normalized = `import "${parent}/hostSurfaceBootstrap";\n` + normalized;
    }
  }
  return normalized;
}

/** Replace only known upstream identity literals in one test source. */
async function normalizeFile(path) {
  const original = await readFile(path, "utf8");
  const normalized = normalizeTestSource(path.replaceAll("\\", "/"), original);
  if (normalized === original) return false;
  if (!check) await writeFile(path, normalized);
  return true;
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  let changed = 0;
  for (const directory of directories) {
    for await (const path of sourceFiles(directory)) {
      if (await normalizeFile(path)) changed += 1;
    }
  }
  for (const file of standaloneFiles) {
    if (await normalizeFile(file)) changed += 1;
  }
  console.log(
    `${check ? "Pending" : "Normalized"} Lite test sources: ${changed}`,
  );
  if (check && changed) process.exitCode = 1;
}
