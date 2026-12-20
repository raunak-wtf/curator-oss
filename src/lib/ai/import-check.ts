// Runs in the generated project's sandbox, using its own TypeScript and path aliases.
// Return only unresolved local module names. The production build remains authoritative.
export const importCheckScript = String.raw`
const ts = require("typescript");
const path = require("node:path");
const root = process.cwd();
const config = ts.readConfigFile("tsconfig.json", ts.sys.readFile);
if (config.error) process.exit(1);
const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
const missing = new Set();
for (const file of JSON.parse(process.argv[1])) {
  const text = ts.sys.readFile(file);
  if (!text) continue;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  for (const stmt of source.statements) {
    if (!ts.isImportDeclaration(stmt) && !ts.isExportDeclaration(stmt)) continue;
    const spec = stmt.moduleSpecifier?.text;
    if (!spec || !/^(?:@\/|\.\.?\/)/.test(spec) || /\.(?:css|scss|svg|png|jpg|webp|woff2?)$/i.test(spec)) continue;
    if (!ts.resolveModuleName(spec, path.resolve(file), options, ts.sys).resolvedModule) missing.add(spec);
  }
  if (missing.size >= 8) break;
}
console.log(JSON.stringify([...missing].slice(0, 8)));
`;

export function parseMissingImports(output: string): string[] {
  try {
    const result: unknown = JSON.parse(output);
    if (!Array.isArray(result)) return [];
    return result.slice(0, 8).filter((item): item is string =>
      typeof item === "string" && item.length < 160 && /^(?:@\/|\.\.?\/)[\w./-]+$/.test(item));
  } catch {
    return [];
  }
}

export function repairImportsPrompt(missing: string[]) {
  return "Local imports could not be resolved in the saved files: " + missing.join(", ") +
    ". In the next batch create the missing modules with matching exports, correct their paths, or inline their implementations. Preserve the requested features. Run the production build after the repairs. Avoid rereading the entire starter.";
}
