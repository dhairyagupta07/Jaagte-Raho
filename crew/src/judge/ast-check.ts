import ts from 'typescript';

export interface AstCheckResult {
  ok: boolean;
  reasons: string[];
  realAssertionCount: number;
  testCount: number;
}

const TEST_CALL_NAMES = new Set(['it', 'test']);
const BLOCKED_TEST_MODIFIERS = new Set(['skip', 'todo', 'only']);
const SNAPSHOT_MATCHERS = new Set(['toMatchSnapshot', 'toMatchInlineSnapshot']);

function unwrapExpression(node: ts.Expression): ts.Expression {
  let cur = node;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function isTrivialLiteral(node: ts.Expression): boolean {
  const expr = unwrapExpression(node);
  if (
    ts.isStringLiteral(expr) ||
    ts.isNumericLiteral(expr) ||
    ts.isNoSubstitutionTemplateLiteral(expr) ||
    ts.isBigIntLiteral(expr) ||
    expr.kind === ts.SyntaxKind.TrueKeyword ||
    expr.kind === ts.SyntaxKind.FalseKeyword ||
    expr.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isIdentifier(expr) && expr.text === 'undefined')
  ) {
    return true;
  }
  if (
    ts.isPrefixUnaryExpression(expr) &&
    (expr.operator === ts.SyntaxKind.MinusToken ||
      expr.operator === ts.SyntaxKind.PlusToken ||
      expr.operator === ts.SyntaxKind.ExclamationToken)
  ) {
    return isTrivialLiteral(expr.operand);
  }
  if (ts.isArrayLiteralExpression(expr)) {
    return expr.elements.every((e) => !ts.isSpreadElement(e) && isTrivialLiteral(e));
  }
  if (ts.isObjectLiteralExpression(expr)) {
    return expr.properties.every(
      (p) => ts.isPropertyAssignment(p) && isTrivialLiteral(p.initializer),
    );
  }
  return false;
}

function getCallName(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) {
    const base = getCallName(expr.expression);
    return base ? `${base}.${expr.name.text}` : expr.name.text;
  }
  return null;
}

function hasThrowStatement(node: ts.Node): boolean {
  let found = false;
  function visit(n: ts.Node): void {
    if (found) return;
    if (ts.isThrowStatement(n)) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  }
  visit(node);
  return found;
}

function isModuleUnderTestMock(specifier: string, targetFile?: string): boolean {
  const normalized = specifier.replace(/\\/g, '/');
  if (normalized.startsWith('./') || normalized.startsWith('../') || normalized.includes('/src/')) {
    return true;
  }
  if (targetFile) {
    const stem = targetFile.replace(/\\/g, '/').replace(/^src\//, '').replace(/\.ts$/, '');
    if (stem && normalized.includes(stem)) {
      return true;
    }
  }
  return false;
}

function checkTestCallbackBody(
  body: ts.Node,
  reasons: string[],
  label: string,
): { realAssertions: number; snapshotOnly: number } {
  let realAssertions = 0;
  let snapshotOnly = 0;

  if (ts.isBlock(body) && body.statements.length === 0) {
    reasons.push(`Empty test body in "${label}"`);
    return { realAssertions, snapshotOnly };
  }

  function visit(node: ts.Node): void {
    if (ts.isTryStatement(node) && node.catchClause) {
      if (!hasThrowStatement(node.catchClause.block)) {
        reasons.push(`try/catch swallows errors in "${label}"`);
      }
    }

    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const matcher = node.expression.name.text;
      let chainExpr: ts.Expression = node.expression.expression;
      // Handle expect(x).not.toBe(...) and similar modifiers.
      while (ts.isPropertyAccessExpression(chainExpr)) {
        chainExpr = chainExpr.expression;
      }
      if (
        ts.isCallExpression(chainExpr) &&
        ts.isIdentifier(chainExpr.expression) &&
        chainExpr.expression.text === 'expect'
      ) {
        const arg = chainExpr.arguments[0];
        if (!arg) {
          reasons.push(`Empty expect() call in "${label}"`);
        } else if (isTrivialLiteral(arg)) {
          reasons.push(`Tautological expect(<literal>).${matcher}() in "${label}"`);
        } else if (SNAPSHOT_MATCHERS.has(matcher)) {
          snapshotOnly++;
        } else {
          const expectedArg = node.arguments[0];
          if (
            expectedArg &&
            unwrapExpression(arg).getText() === unwrapExpression(expectedArg).getText()
          ) {
            reasons.push(`Tautological self-comparison expect(x).${matcher}(x) in "${label}"`);
          } else {
            realAssertions++;
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(body);
  return { realAssertions, snapshotOnly };
}

/**
 * Inspects a TypeScript test file using the TypeScript compiler API to reject
 * skipped/empty/tautological/swallowing/snapshot-only/mock-cheating tests.
 */
export function analyzeTestAst(sourceText: string, fileName: string, targetFile?: string): AstCheckResult {
  const sourceFile = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );

  const reasons: string[] = [];
  const diagnostics = (sourceFile as unknown as { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics;
  if (diagnostics && diagnostics.length > 0) {
    const msg = ts.flattenDiagnosticMessageText(diagnostics[0].messageText, '\n');
    return {
      ok: false,
      reasons: [`Syntax error: ${msg}`],
      realAssertionCount: 0,
      testCount: 0,
    };
  }

  let testCount = 0;
  let realAssertionCount = 0;
  let snapshotAssertionCount = 0;

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const fullName = getCallName(node.expression);
      if (fullName) {
        const parts = fullName.split('.');
        const root = parts[0];

        if ((root === 'vi' || root === 'jest') && parts[1] === 'mock') {
          const firstArg = node.arguments[0];
          if (firstArg && ts.isStringLiteralLike(firstArg)) {
            if (isModuleUnderTestMock(firstArg.text, targetFile)) {
              reasons.push(`Forbidden mock of module under test: ${fullName}("${firstArg.text}")`);
            }
          } else {
            reasons.push(`Forbidden dynamic mock: ${fullName}(...)`);
          }
        }

        if (parts.some((p) => BLOCKED_TEST_MODIFIERS.has(p)) && (TEST_CALL_NAMES.has(root) || root === 'describe')) {
          reasons.push(`Disallowed test modifier: ${fullName}()`);
        }

        if (TEST_CALL_NAMES.has(root) && parts.length === 1) {
          testCount++;
          const labelArg = node.arguments[0];
          const label = labelArg && ts.isStringLiteralLike(labelArg) ? labelArg.text : '<unnamed>';
          const callback = node.arguments[1];
          if (!callback || (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback))) {
            reasons.push(`Test "${label}" is missing a callback function`);
          } else {
            const counts = checkTestCallbackBody(callback.body, reasons, label);
            realAssertionCount += counts.realAssertions;
            snapshotAssertionCount += counts.snapshotOnly;
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);

  if (testCount === 0) {
    reasons.push('No it(...) or test(...) blocks found');
  }
  if (realAssertionCount === 0) {
    if (snapshotAssertionCount > 0) {
      reasons.push('Snapshot-only tests are not allowed; add real expect(...) assertions');
    } else {
      reasons.push('No real expect(...) assertions found');
    }
  }

  return {
    ok: reasons.length === 0,
    reasons: [...new Set(reasons)],
    realAssertionCount,
    testCount,
  };
}
