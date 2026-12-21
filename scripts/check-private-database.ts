/** Block accidental host SQL when importing changes from upstream. */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";

// Exact operations, including occurrence counts. Keep the host API available
// for native item operations without handing it to any private store.
const allowed = new Map<string, string[]>([
  ["src/core/zoteroDb.ts", ["DB:identity"]],
  ["src/utils/privateStorage.ts", ["DB:identity", "DBConnection:new"]],
  ["src/services/libraryTextIndex/db.ts", ["DBConnection:feature"]],
  [
    "src/services/notePersistence.ts",
    ["DB:inTransaction", "DB:waitForTransaction"],
  ],
  ["src/shared/paperConversationRestore.ts", ["DB:select", "DB:select"]],
  ["src/agent/services/zotero/tagCapability.ts", ["DB:select"]],
  [
    "src/agent/services/zotero/itemCapability.ts",
    ["DB:nativeTransaction", "DB:temp"],
  ],
  ["src/agent/tools/write/noteWrite.ts", ["DB:executeTransaction"]],
]);

// A native item or storage operation can write the main DB without using SQL
const syncMutations = new Set([
  "save",
  "saveTx",
  "erase",
  "eraseTx",
  "trash",
  "trashTx",
  "importFromFile",
  "importFromURL",
  "linkFromFile",
  "linkFromURL",
  "importFromSnapshotContent",
  "attachmentSyncState",
  "setSyncState",
  "setSyncedHash",
  "setSyncedModificationTime",
  "setAttachmentState",
  "Runner",
  "downloadFile",
  "uploadFile",
  "queueItem",
]);

/** Read property names from dot access, literal subscripts and destructuring. */
function propertyName(node: ts.Node): string | undefined {
  let name: string | undefined;
  if (ts.isPropertyAccessExpression(node)) name = node.name.text;
  if (
    ts.isElementAccessExpression(node) &&
    ts.isStringLiteralLike(node.argumentExpression)
  )
    name = node.argumentExpression.text;
  if (ts.isBindingElement(node))
    name = (node.propertyName || node.name).getText().replace(/['"]/g, "");
  return name;
}

/** Classify reviewed uses by syntax. Dynamic SQL or an alias requires review. */
function operation(node: ts.Node): string {
  const parent = node.parent;
  if (ts.isNewExpression(parent)) return "new";
  if (
    ts.isPrefixUnaryExpression(parent) &&
    parent.operator === ts.SyntaxKind.ExclamationToken
  )
    return "feature";
  if (
    ts.isBinaryExpression(parent) &&
    parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
  )
    return "identity";
  if (
    ts.isVariableDeclaration(parent) &&
    parent.initializer === node &&
    node.getText().includes("executeTransaction")
  )
    return "nativeTransaction";
  if (!ts.isPropertyAccessExpression(parent)) return "alias";
  if (parent.name.text !== "queryAsync") return parent.name.text;
  if (!ts.isCallExpression(parent.parent)) return "queryAlias";
  const sql = parent.parent.arguments[0]?.getText() || "";
  if (/^[`'"]SELECT\s/i.test(sql) && !/;|llm_for_zotero|zoterollm/i.test(sql))
    return "select";
  if (sql === "`DROP TABLE IF EXISTS temp.${tempTable}`") return "temp";
  return "sql";
}

/** Find host connection references outside the enumerated native operations. */
export function checkPrivateDatabase(root: string): void {
  const pending = new Map(
    Array.from(allowed, ([file, entries]) => [file, [...entries]] as const),
  );
  const errors: string[] = [];
  /** Scan source files only. Vendored libraries are packaged independently. */
  function scan(directory: string): void {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "vendor") scan(path);
        continue;
      }
      if (!/\.[cm]?[jt]sx?$/.test(entry.name)) continue;
      const source = readFileSync(path, "utf8");
      const file = relative(root, path).split(sep).join("/");
      const sync =
        file.startsWith("src/services/sync/") ||
        /^src\/services\/mineru\/(sync|mineruWebDav)\.ts$/.test(file) ||
        file === "src/modules/preferences/syncPanel.ts";
      if (!sync && !/\bDB(?:Connection)?\b/.test(source)) continue;
      const ast = ts.createSourceFile(
        file,
        source,
        ts.ScriptTarget.Latest,
        true,
      );
      /** Check each executable reference once, ignoring comments and types. */
      function visit(node: ts.Node): void {
        const property = propertyName(node);
        if (
          sync &&
          property &&
          (syncMutations.has(property) ||
            (ts.isNewExpression(node.parent) &&
              ["Item", "Collection", "Search"].includes(property)))
        ) {
          errors.push(
            `${file}:${ast.getLineAndCharacterOfPosition(node.getStart()).line + 1} native sync write risk ${property}`,
          );
        }
        if (property === "DB" || property === "DBConnection") {
          const key = property + ":" + operation(node);
          const entries = pending.get(file);
          const index = entries?.indexOf(key) ?? -1;
          if (entries && index >= 0) entries.splice(index, 1);
          else
            errors.push(
              `${file}:${ast.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${key}`,
            );
        }
        ts.forEachChild(node, visit);
      }
      visit(ast);
    }
  }
  scan(join(root, "src"));
  scan(join(root, "addon"));
  for (const [file, entries] of pending) {
    if (entries.length)
      errors.push(`${file} unused approvals ${entries.join(", ")}`);
  }
  if (errors.length)
    throw new Error(
      "Review host database access before building Lite\n" + errors.join("\n"),
    );
}

if (/check-private-database\.ts$/.test(process.argv[1] || ""))
  checkPrivateDatabase(process.cwd());
