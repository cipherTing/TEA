import ts from "typescript";

export class TranspileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranspileError";
  }
}

function formatLineCol(sf: ts.SourceFile, pos: number): string {
  const lc = sf.getLineAndCharacterOfPosition(Math.max(0, pos));
  return `line ${lc.line + 1}, column ${lc.character + 1}`;
}

function validateAst(sf: ts.SourceFile): void {
  const withDiag = sf as ts.SourceFile & {
    parseDiagnostics?: readonly ts.DiagnosticWithLocation[];
  };
  const parseDiags = withDiag.parseDiagnostics ?? [];
  if (parseDiags.length > 0) {
    const first = parseDiags[0]!;
    const msg = ts.flattenDiagnosticMessageText(first.messageText, "\n");
    const loc =
      typeof first.start === "number"
        ? formatLineCol(sf, first.start)
        : "unknown location";
    throw new TranspileError(`Syntax error at ${loc}: ${msg}`);
  }

  function visit(node: ts.Node, insideFunctionOrClass: boolean): void {
    if (ts.isEnumDeclaration(node)) {
      throw new TranspileError(
        `Unsupported TypeScript syntax at ${formatLineCol(sf, node.getStart(sf))}: enum declarations are not supported in tea_run_code (use string literal unions or const objects instead).`,
      );
    }
    if (ts.isModuleDeclaration(node)) {
      throw new TranspileError(
        `Unsupported syntax at ${formatLineCol(sf, node.getStart(sf))}: namespace/module declarations are not supported in tea_run_code.`,
      );
    }
    if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node)) {
      throw new TranspileError(
        `Unsupported syntax at ${formatLineCol(sf, node.getStart(sf))}: import statements are not supported in tea_run_code; use the pre-injected global tea and inspect directly.`,
      );
    }
    if (ts.isExportDeclaration(node) || ts.isExportAssignment(node)) {
      throw new TranspileError(
        `Unsupported syntax at ${formatLineCol(sf, node.getStart(sf))}: export statements are not supported in tea_run_code; pass values to inspect(...) instead.`,
      );
    }
    if (ts.canHaveModifiers(node)) {
      const mods = ts.getModifiers(node);
      if (mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
        throw new TranspileError(
          `Unsupported syntax at ${formatLineCol(sf, node.getStart(sf))}: export modifiers are not supported in tea_run_code; declare bindings without export and pass outputs to inspect(...).`,
        );
      }
    }
    if (!insideFunctionOrClass && ts.isReturnStatement(node)) {
      throw new TranspileError(
        `Unsupported top-level return at ${formatLineCol(sf, node.getStart(sf))}: pass outputs to inspect(...) or throw an Error to abort execution.`,
      );
    }

    const nextInside =
      insideFunctionOrClass ||
      ts.isFunctionLike(node) ||
      ts.isClassLike(node);
    ts.forEachChild(node, (child) => visit(child, nextInside));
  }

  ts.forEachChild(sf, (stmt) => visit(stmt, false));
}

function collectBindingNames(name: ts.BindingName, out: string[]): void {
  if (ts.isIdentifier(name)) {
    out.push(name.text);
    return;
  }
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) {
        collectBindingNames(el.name, out);
      }
    }
  }
}

/**
 * Validate TypeScript/JavaScript user code, erase TS types, and wrap into an
 * async runner that persists top-level bindings into `__global` after each
 * statement (so partial progress survives errors and re-declaring const/let
 * across calls never raises SyntaxError).
 */
export function transpileUserCode(code: string): string {
  const sourceFile = ts.createSourceFile(
    "tea_run_code.ts",
    code,
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.TS,
  );
  validateAst(sourceFile);

  const erased = ts.transpileModule(code, {
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      isolatedModules: false,
      removeComments: false,
      strict: false,
    },
  });

  if (erased.diagnostics && erased.diagnostics.length > 0) {
    const first = erased.diagnostics[0]!;
    const msg = ts.flattenDiagnosticMessageText(first.messageText, "\n");
    throw new TranspileError(`Transpile error: ${msg}`);
  }

  const jsText = erased.outputText;
  const jsFile = ts.createSourceFile(
    "tea_run_code.js",
    jsText,
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.JS,
  );

  const hoistedFunctions: string[] = [];
  const bodyLines: string[] = [];
  let rhsSeq = 0;

  for (const stmt of jsFile.statements) {
    if (ts.isEmptyStatement(stmt)) continue;

    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const fnName = stmt.name.text;
      const rawText = jsText.slice(stmt.getStart(jsFile), stmt.getEnd()).trim();
      hoistedFunctions.push(`__global[${JSON.stringify(fnName)}] = (${rawText});`);
      continue;
    }

    if (ts.isClassDeclaration(stmt) && stmt.name) {
      const clsName = stmt.name.text;
      const rawText = jsText.slice(stmt.getStart(jsFile), stmt.getEnd()).trim();
      bodyLines.push(`__global[${JSON.stringify(clsName)}] = (${rawText});`);
      continue;
    }

    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        const names: string[] = [];
        collectBindingNames(decl.name, names);
        const bindingText = jsText
          .slice(decl.name.getStart(jsFile), decl.name.getEnd())
          .trim();

        if (!decl.initializer) {
          if (names.length > 0) {
            bodyLines.push(
              names
                .map((n) => `__global[${JSON.stringify(n)}] = undefined;`)
                .join(" "),
            );
          }
          continue;
        }

        const initText = jsText
          .slice(decl.initializer.getStart(jsFile), decl.initializer.getEnd())
          .trim();
        const tmpVar = `__tea_rhs_${rhsSeq}`;
        rhsSeq += 1;
        const assigns = names
          .map((n) => `__global[${JSON.stringify(n)}] = ${n};`)
          .join(" ");
        bodyLines.push(
          `const ${tmpVar} = (${initText});\n{ const ${bindingText} = ${tmpVar}; ${assigns} }`,
        );
      }
      continue;
    }

    const rawStmt = jsText.slice(stmt.getStart(jsFile), stmt.getEnd()).trim();
    if (rawStmt) bodyLines.push(rawStmt);
  }

  const allLines = [...hoistedFunctions, ...bodyLines];
  return `(async function(__global, tea, inspect) {\n"use strict";\n${allLines.join("\n")}\n})`;
}
