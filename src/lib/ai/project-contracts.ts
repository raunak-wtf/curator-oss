import { z } from "zod";

// Run only in the project sandbox. Read the installed compiler and project config,
// never execute generated modules or emit JS, declarations or a build cache.
export const contractProbe = String.raw`
const ts = require("typescript");
const path = require("node:path");
const config = ts.readConfigFile("tsconfig.json", ts.sys.readFile);
if (config.error) process.exit(2);
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, process.cwd());
const files = parsed.fileNames.filter(f => !f.includes("/.next/") && !f.includes("/node_modules/"));
if (!files.length || files.length > 400) process.exit(2);
const program = ts.createProgram(files, { ...parsed.options, skipLibCheck: true, noEmit: true });
const checker = program.getTypeChecker();
const contracts = [], errors = [];
for (const file of program.getSourceFiles()) {
  const name = path.relative(process.cwd(), file.fileName).replaceAll("\\","/");
  if (file.isDeclarationFile || name.startsWith("..") || /(^|\/)(node_modules|\.next)\//.test(name)) continue;
  if (file.symbol && contracts.length < 36) {
    const names = [];
    for (const exp of checker.getExportsOfModule(file.symbol).slice(0, 16)) {
      const decl = exp.declarations?.[0];
      if (!decl || !/^[\w$]+$/.test(exp.name)) continue;
      if (ts.isTypeAliasDeclaration(decl) || ts.isInterfaceDeclaration(decl)) {
        const props = checker.getDeclaredTypeOfSymbol(exp).getProperties().slice(0,24).map(p=>p.name);
        names.push(exp.name+"{"+props.join(",")+"}");
      } else names.push(exp.name);
    }
    if (names.length) contracts.push([name,names.join(" ").slice(0,400)]);
  }
  if (errors.length >= 12) continue;
  for (const d of [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)]) {
    if (d.category !== ts.DiagnosticCategory.Error) continue;
    const line = file.getLineAndCharacterOfPosition(d.start ?? 0).line + 1;
    errors.push(name+"("+line+",1): error TS"+d.code+": "+ts.flattenDiagnosticMessageText(d.messageText," ").slice(0,240));
    if (errors.length >= 12) break;
  }
}
contracts.sort((a,b)=>Number(!a[1].includes("{"))-Number(!b[1].includes("{")));
console.log(JSON.stringify({ contracts, errors }));
`;

const report = z.object({
  contracts: z.array(z.tuple([z.string().max(240), z.string().max(400)])).max(36),
  errors: z.array(z.string().max(540)).max(12),
});

export function parseContracts(output: string) {
  if (output.length > 40000) return null;
  try {
    const { contracts, errors } = report.parse(JSON.parse(output));
    const definitions = contracts.filter(([file, names]) =>
      /^[\w./()\[\]@-]+$/.test(file) && /^[\w$ {},]+$/.test(names)
    ).map(([path, names]) => path + " " + names).join("\n").slice(0, 2200);
    return { definitions, errors: errors.join("\n").slice(0, 2400) };
  } catch { return null; }
}

export function shouldProbeContracts(input: {
  writes: number; probes: number; failed: boolean; remainingMs: number; resumedTask: boolean;
}) {
  if (input.remainingMs < 30000 || input.probes >= 4) return false;
  if (!input.probes && input.resumedTask) return true;
  return input.writes >= (input.failed ? 1 : input.probes ? 6 : 4);
}
