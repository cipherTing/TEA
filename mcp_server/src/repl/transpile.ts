import { createRequire } from "node:module";
import type tsModule from "typescript";

type TypeScriptApi = typeof tsModule;

let cachedTs: TypeScriptApi | null = null;
let loadingTsPromise: Promise<TypeScriptApi> | null = null;

export class TranspileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranspileError";
  }
}

/** Lazily loads the TypeScript compiler so server cold start pays zero TS memory/CPU cost. */
async function ensureCompiler(): Promise<TypeScriptApi> {
  if (cachedTs) return cachedTs;
  if (!loadingTsPromise) {
    loadingTsPromise = import("typescript")
      .then((mod) => {
        const resolved = (mod.default ?? mod) as TypeScriptApi;
        cachedTs = resolved;
        return resolved;
      })
      .catch((err) => {
        loadingTsPromise = null;
        throw err;
      });
  }
  return loadingTsPromise;
}

function getCompilerSync(): TypeScriptApi {
  if (cachedTs) return cachedTs;
  const req = createRequire(import.meta.url);
  const loaded = req("typescript") as TypeScriptApi;
  cachedTs = loaded;
  return loaded;
}

function formatLineCol(sf: tsModule.SourceFile, pos: number): string {
  const lc = sf.getLineAndCharacterOfPosition(Math.max(0, pos));
  return `line ${lc.line + 1}, column ${lc.character + 1}`;
}

function collectBindingNames(ts: TypeScriptApi, name: tsModule.BindingName, out: string[]): void {
  if (ts.isIdentifier(name)) {
    out.push(name.text);
    return;
  }
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) {
        collectBindingNames(ts, el.name, out);
      }
    }
  }
}

function validateAndCollectIdentifiers(
  ts: TypeScriptApi,
  sf: tsModule.SourceFile,
  usedIdentifiers: Set<string>,
): TranspileError | null {
  let firstError: TranspileError | null = null;
  const record = (msg: string): void => {
    if (!firstError) {
      firstError = new TranspileError(msg);
    }
  };

  function visit(node: tsModule.Node, returnContext: "top" | "function" | "static_block"): void {
    if (ts.isIdentifier(node)) {
      usedIdentifiers.add(node.text);
    }

    if (firstError === null) {
      if (ts.isEnumDeclaration(node)) {
        record(
          `Unsupported TypeScript syntax at ${formatLineCol(sf, node.getStart(sf))}: enum declarations are not supported in tea_run_code (use string literal unions or const objects instead).`,
        );
      } else if (ts.isModuleDeclaration(node)) {
        record(
          `Unsupported syntax at ${formatLineCol(sf, node.getStart(sf))}: namespace/module declarations are not supported in tea_run_code.`,
        );
      } else if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node)) {
        record(
          `Unsupported syntax at ${formatLineCol(sf, node.getStart(sf))}: import statements are not supported in tea_run_code; use the pre-injected global tea and inspect directly.`,
        );
      } else if (ts.isExportDeclaration(node) || ts.isExportAssignment(node)) {
        record(
          `Unsupported syntax at ${formatLineCol(sf, node.getStart(sf))}: export statements are not supported in tea_run_code; pass values to inspect(...) instead.`,
        );
      } else if (ts.canHaveModifiers(node)) {
        const mods = ts.getModifiers(node);
        if (mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
          record(
            `Unsupported syntax at ${formatLineCol(sf, node.getStart(sf))}: export modifiers are not supported in tea_run_code; declare bindings without export and pass outputs to inspect(...).`,
          );
        }
      }

      if (firstError === null && ts.isReturnStatement(node)) {
        if (returnContext === "top") {
          record(
            `Unsupported top-level return at ${formatLineCol(sf, node.getStart(sf))}: pass outputs to inspect(...) or throw an Error to abort execution.`,
          );
        } else if (returnContext === "static_block") {
          record(
            `Unsupported return inside class static block at ${formatLineCol(sf, node.getStart(sf))}: remove the return statement or move it into a function.`,
          );
        }
      }
    }

    let nextContext = returnContext;
    if (ts.isFunctionLike(node)) {
      nextContext = "function";
    } else if (ts.isClassStaticBlockDeclaration(node)) {
      nextContext = "static_block";
    } else if (ts.isClassLike(node)) {
      nextContext = returnContext === "function" ? "function" : "top";
    }

    ts.forEachChild(node, (child) => visit(child, nextContext));
  }

  ts.forEachChild(sf, (stmt) => visit(stmt, "top"));
  return firstError;
}

function allocateHygienicTemp(usedIdentifiers: Set<string>, counter: { value: number }): string {
  while (true) {
    const candidate = `__tea_rhs_${counter.value}`;
    counter.value += 1;
    if (!usedIdentifiers.has(candidate)) {
      usedIdentifiers.add(candidate);
      return candidate;
    }
  }
}

function assignGlobalStatement(
  ts: TypeScriptApi,
  factory: tsModule.NodeFactory,
  name: string,
  rhs: tsModule.Expression,
): tsModule.Statement {
  return factory.createExpressionStatement(
    factory.createBinaryExpression(
      factory.createElementAccessExpression(
        factory.createIdentifier("__global"),
        factory.createStringLiteral(name),
      ),
      factory.createToken(ts.SyntaxKind.EqualsToken),
      rhs,
    ),
  );
}

function transpileWithCompiler(ts: TypeScriptApi, code: string): string {
  const usedIdentifiers = new Set<string>(["__global", "tea", "inspect"]);
  const validation: { error: TranspileError | null } = { error: null };
  const tempCounter = { value: 0 };

  const beforeValidate: tsModule.TransformerFactory<tsModule.SourceFile> = () => (sf) => {
    validation.error = validateAndCollectIdentifiers(ts, sf, usedIdentifiers);
    return sf;
  };

  const afterWrap: tsModule.TransformerFactory<tsModule.SourceFile> = (ctx) => {
    const { factory } = ctx;
    return (sf) => {
      const hoistedFunctions: tsModule.Statement[] = [];
      const bodyStatements: tsModule.Statement[] = [];

      for (const stmt of sf.statements) {
        if (ts.isEmptyStatement(stmt) || ts.isNotEmittedStatement(stmt)) continue;

        if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
          const fnExpr = factory.createFunctionExpression(
            ts.getModifiers(stmt),
            stmt.asteriskToken,
            stmt.name,
            stmt.typeParameters,
            stmt.parameters,
            stmt.type,
            stmt.body,
          );
          hoistedFunctions.push(
            assignGlobalStatement(
              ts,
              factory,
              stmt.name.text,
              factory.createParenthesizedExpression(fnExpr),
            ),
          );
          continue;
        }

        if (ts.isClassDeclaration(stmt) && stmt.name) {
          const clsExpr = factory.createClassExpression(
            ts.getModifiers(stmt),
            stmt.name,
            stmt.typeParameters,
            stmt.heritageClauses,
            stmt.members,
          );
          bodyStatements.push(
            assignGlobalStatement(
              ts,
              factory,
              stmt.name.text,
              factory.createParenthesizedExpression(clsExpr),
            ),
          );
          continue;
        }

        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            const names: string[] = [];
            collectBindingNames(ts, decl.name, names);

            if (!decl.initializer) {
              for (const n of names) {
                bodyStatements.push(
                  assignGlobalStatement(ts, factory, n, factory.createIdentifier("undefined")),
                );
              }
              continue;
            }

            const tmpName = allocateHygienicTemp(usedIdentifiers, tempCounter);
            const tmpDecl = factory.createVariableStatement(
              undefined,
              factory.createVariableDeclarationList(
                [
                  factory.createVariableDeclaration(
                    factory.createIdentifier(tmpName),
                    undefined,
                    undefined,
                    factory.createParenthesizedExpression(decl.initializer),
                  ),
                ],
                ts.NodeFlags.Const,
              ),
            );
            const bindingDecl = factory.createVariableStatement(
              undefined,
              factory.createVariableDeclarationList(
                [
                  factory.createVariableDeclaration(
                    decl.name,
                    undefined,
                    undefined,
                    factory.createIdentifier(tmpName),
                  ),
                ],
                ts.NodeFlags.Const,
              ),
            );
            const globalAssigns = names.map((n) =>
              assignGlobalStatement(ts, factory, n, factory.createIdentifier(n)),
            );
            bodyStatements.push(
              tmpDecl,
              factory.createBlock([bindingDecl, ...globalAssigns], true),
            );
          }
          continue;
        }

        bodyStatements.push(stmt);
      }

      const strictDirective = factory.createExpressionStatement(
        factory.createStringLiteral("use strict"),
      );
      const wrapperFn = factory.createFunctionExpression(
        [factory.createToken(ts.SyntaxKind.AsyncKeyword)],
        undefined,
        undefined,
        undefined,
        [
          factory.createParameterDeclaration(undefined, undefined, "__global"),
          factory.createParameterDeclaration(undefined, undefined, "tea"),
          factory.createParameterDeclaration(undefined, undefined, "inspect"),
        ],
        undefined,
        factory.createBlock([strictDirective, ...hoistedFunctions, ...bodyStatements], true),
      );

      return factory.updateSourceFile(sf, [
        factory.createExpressionStatement(factory.createParenthesizedExpression(wrapperFn)),
      ]);
    };
  };

  const erased = ts.transpileModule(code, {
    fileName: "tea_run_code.ts",
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.ESNext,
      isolatedModules: false,
      removeComments: false,
      strict: false,
    },
    transformers: {
      before: [beforeValidate],
      after: [afterWrap],
    },
  });

  if (erased.diagnostics && erased.diagnostics.length > 0) {
    const first = erased.diagnostics[0];
    if (first) {
      const msg = ts.flattenDiagnosticMessageText(first.messageText, "\n");
      const loc =
        first.file && typeof first.start === "number"
          ? formatLineCol(first.file, first.start)
          : null;
      throw new TranspileError(loc ? `Syntax error at ${loc}: ${msg}` : `Transpile error: ${msg}`);
    }
  }

  if (validation.error !== null) {
    throw validation.error;
  }

  return erased.outputText.trimEnd().replace(/;$/, "");
}

/**
 * Validate TypeScript/JavaScript user code in a single parse pass, erase TS
 * types targeting ES2023, and wrap into an async runner that persists top-level
 * bindings into `__global` after each statement.
 */
export async function transpileUserCodeAsync(code: string): Promise<string> {
  const ts = await ensureCompiler();
  return transpileWithCompiler(ts, code);
}

/**
 * Synchronous compatibility entry point for direct callers/tests. Lazily loads
 * `typescript` via `createRequire` only on first invocation so module import
 * stays free of TypeScript compiler startup overhead.
 */
export function transpileUserCode(code: string): string {
  return transpileWithCompiler(getCompilerSync(), code);
}
