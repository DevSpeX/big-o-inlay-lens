import type Parser from 'web-tree-sitter';
import {
  BIG_O_ORDER,
  compareBigO,
  maxBigO,
  type BigO,
  type ComplexityConfidence,
  type ComplexityFinding,
  type ComplexityReason,
  type SourcePosition,
  type SourceRange,
} from '../../types';

type SyntaxNode = Parser.SyntaxNode;

const MAX_AST_DEPTH = 128;

const CONFIDENCE_RANK: Record<ComplexityConfidence, number> = {
  low: 0,
  medium: 1,
  high: 2,
};

type ContainerKind = 'linear' | 'hash' | 'unknown';

const LINEAR_TYPE_NAMES = new Set([
  'list',
  'List',
  'tuple',
  'Tuple',
  'str',
  'bytes',
  'bytearray',
  'Sequence',
  'MutableSequence',
  'deque',
]);

const HASH_TYPE_NAMES = new Set([
  'set',
  'Set',
  'frozenset',
  'FrozenSet',
  'dict',
  'Dict',
  'Mapping',
  'MutableMapping',
  'defaultdict',
  'Counter',
  'OrderedDict',
  'AbstractSet',
  'MutableSet',
  'range',
]);

const GENERATOR_CONSUMING_BUILTINS = new Set([
  'sum',
  'any',
  'all',
  'list',
  'set',
  'dict',
  'tuple',
  'min',
  'max',
  'sorted',
  'frozenset',
]);

const LINEAR_BUILTINS = new Set(['sum', 'min', 'max', 'any', 'all']);

const LINEAR_LIST_METHODS = new Set(['index', 'count', 'remove']);

const HASH_VIEW_METHODS = new Set(['keys', 'items', 'values']);

const COMPREHENSION_TYPES = new Set([
  'list_comprehension',
  'dictionary_comprehension',
  'set_comprehension',
  'generator_expression',
]);

const SKIP_SCOPE_TYPES = new Set(['function_definition', 'class_definition']);

interface AnalysisContext {
  readonly functionName: string;
  readonly isMethod: boolean;
  readonly containerEnv: Map<string, ContainerKind>;
  readonly bodyHasMidHalving: boolean;
  readonly reasons: ComplexityReason[];
  localWork: BigO;
  confidence: ComplexityConfidence;
  isPartial: boolean;
}

interface RecursionSummary {
  branchFactor: number;
  inLoop: boolean;
  hasHalving: boolean;
  firstLine: number | null;
}

interface FunctionCandidate {
  node: SyntaxNode;
  isMethod: boolean;
}

function degreeToBigO(degree: number): BigO {
  if (degree <= 0) {
    return 'O(1)';
  }
  if (degree === 1) {
    return 'O(n)';
  }
  if (degree === 2) {
    return 'O(n²)';
  }
  if (degree === 3) {
    return 'O(n³)';
  }
  return 'O(n^k)';
}

function multiplyWithLoopDepth(depth: number, hasLogFactor: boolean): BigO {
  if (!hasLogFactor) {
    return degreeToBigO(depth);
  }
  if (depth <= 0) {
    return 'O(log n)';
  }
  if (depth === 1) {
    return 'O(n log n)';
  }
  return degreeToBigO(depth);
}

function lowerConfidence(ctx: AnalysisContext, next: ComplexityConfidence): void {
  if (CONFIDENCE_RANK[next] < CONFIDENCE_RANK[ctx.confidence]) {
    ctx.confidence = next;
  }
}

function bumpWork(ctx: AnalysisContext, candidate: BigO): void {
  ctx.localWork = maxBigO(ctx.localWork, candidate);
}

function addReason(
  ctx: AnalysisContext,
  line: number,
  contribution: BigO,
  message: string
): void {
  ctx.reasons.push({ line, contribution, message });
}

function isErrorNode(node: SyntaxNode): boolean {
  return node.type === 'ERROR' || node.isMissing;
}

function safeNamedChildren(node: SyntaxNode | null | undefined): SyntaxNode[] {
  if (!node) {
    return [];
  }
  return node.namedChildren ?? [];
}

function safeChildForField(
  node: SyntaxNode | null | undefined,
  fieldName: string
): SyntaxNode | null {
  if (!node) {
    return null;
  }
  try {
    return node.childForFieldName(fieldName) ?? null;
  } catch {
    return null;
  }
}

function isNumericLiteral(node: SyntaxNode | null): boolean {
  if (!node) {
    return false;
  }
  if (node.type === 'integer' || node.type === 'float') {
    return true;
  }
  if (node.type === 'unary_operator') {
    const operand = safeChildForField(node, 'argument');
    return isNumericLiteral(operand);
  }
  return false;
}

function isConstantRangeCall(node: SyntaxNode): boolean {
  if (node.type !== 'call') {
    return false;
  }
  const fn = safeChildForField(node, 'function');
  if (!fn || fn.type !== 'identifier' || fn.text !== 'range') {
    return false;
  }
  const argsNode = safeChildForField(node, 'arguments');
  const args = safeNamedChildren(argsNode).filter((child) => !isErrorNode(child));
  if (args.length < 1 || args.length > 3) {
    return false;
  }
  return args.every((arg) => isNumericLiteral(arg));
}

function isConstantIterable(node: SyntaxNode | null): boolean {
  if (!node || isErrorNode(node)) {
    return false;
  }
  if (isConstantRangeCall(node)) {
    return true;
  }
  if (node.type === 'list' || node.type === 'tuple' || node.type === 'set') {
    const elements = safeNamedChildren(node);
    return elements.every((el) => !isErrorNode(el) && el.type !== 'list_splat');
  }
  if (node.type === 'string') {
    return true;
  }
  return false;
}

function isZeroInteger(node: SyntaxNode | null): boolean {
  return !!node && node.type === 'integer' && node.text.trim() === '0';
}

function getBaseTypeName(typeNode: SyntaxNode | null): string | null {
  if (!typeNode || isErrorNode(typeNode)) {
    return null;
  }
  if (typeNode.type === 'type') {
    const first = safeNamedChildren(typeNode)[0];
    return getBaseTypeName(first ?? null);
  }
  if (typeNode.type === 'identifier') {
    return typeNode.text;
  }
  if (typeNode.type === 'generic_type') {
    const first = safeNamedChildren(typeNode)[0];
    return getBaseTypeName(first ?? null);
  }
  if (typeNode.type === 'subscript') {
    const value = safeChildForField(typeNode, 'value');
    return getBaseTypeName(value);
  }
  if (typeNode.type === 'attribute') {
    const attr = safeChildForField(typeNode, 'attribute');
    return attr ? attr.text : null;
  }
  return null;
}

function classifyTypeAnnotation(typeNode: SyntaxNode | null): ContainerKind {
  const name = getBaseTypeName(typeNode);
  if (!name) {
    return 'unknown';
  }
  if (LINEAR_TYPE_NAMES.has(name)) {
    return 'linear';
  }
  if (HASH_TYPE_NAMES.has(name)) {
    return 'hash';
  }
  return 'unknown';
}

function classifyExpressionContainer(
  node: SyntaxNode | null,
  env: Map<string, ContainerKind>
): { kind: ContainerKind; source: 'literal' | 'annotation_or_expr' | 'assignment' | 'unknown' } {
  if (!node || isErrorNode(node)) {
    return { kind: 'unknown', source: 'unknown' };
  }

  switch (node.type) {
    case 'list':
    case 'tuple':
    case 'string':
    case 'concatenated_string':
    case 'list_comprehension':
      return { kind: 'linear', source: 'literal' };

    case 'set':
    case 'dictionary':
    case 'set_comprehension':
    case 'dictionary_comprehension':
      return { kind: 'hash', source: 'literal' };

    case 'parenthesized_expression': {
      const inner = safeNamedChildren(node)[0] ?? null;
      return classifyExpressionContainer(inner, env);
    }

    case 'call': {
      const fn = safeChildForField(node, 'function');
      if (fn?.type === 'identifier') {
        if (fn.text === 'list' || fn.text === 'tuple' || fn.text === 'str') {
          return { kind: 'linear', source: 'annotation_or_expr' };
        }
        if (
          fn.text === 'set' ||
          fn.text === 'dict' ||
          fn.text === 'frozenset' ||
          fn.text === 'range'
        ) {
          return { kind: 'hash', source: 'annotation_or_expr' };
        }
      }
      if (fn?.type === 'attribute') {
        const attr = safeChildForField(fn, 'attribute');
        if (attr && HASH_VIEW_METHODS.has(attr.text)) {
          return { kind: 'hash', source: 'annotation_or_expr' };
        }
      }
      return { kind: 'unknown', source: 'unknown' };
    }

    case 'identifier': {
      const known = env.get(node.text);
      if (known === 'linear' || known === 'hash') {
        return { kind: known, source: 'assignment' };
      }
      return { kind: 'unknown', source: 'unknown' };
    }

    default:
      return { kind: 'unknown', source: 'unknown' };
  }
}

function collectContainerEnv(fnNode: SyntaxNode, bodyNode: SyntaxNode): Map<string, ContainerKind> {
  const env = new Map<string, ContainerKind>();
  const paramsNode = safeChildForField(fnNode, 'parameters');

  for (const param of safeNamedChildren(paramsNode)) {
    if (isErrorNode(param)) {
      continue;
    }
    if (param.type === 'typed_parameter' || param.type === 'typed_default_parameter') {
      const nameNode =
        safeChildForField(param, 'name') ??
        safeNamedChildren(param).find((child) => child.type === 'identifier') ??
        null;
      const typeNode = safeChildForField(param, 'type');
      const kind = classifyTypeAnnotation(typeNode);
      if (nameNode && kind !== 'unknown') {
        env.set(nameNode.text, kind);
      }
    }
  }

  const walkAssignments = (node: SyntaxNode, depth: number): void => {
    if (depth > MAX_AST_DEPTH || isErrorNode(node)) {
      return;
    }
    if (SKIP_SCOPE_TYPES.has(node.type)) {
      return;
    }
    if (node.type === 'assignment') {
      const left = safeChildForField(node, 'left');
      const right = safeChildForField(node, 'right');
      const typeNode = safeChildForField(node, 'type');
      if (left?.type === 'identifier') {
        const typeKind = classifyTypeAnnotation(typeNode);
        if (typeKind !== 'unknown') {
          env.set(left.text, typeKind);
        } else {
          const rhs = classifyExpressionContainer(right, env);
          if (rhs.kind !== 'unknown') {
            env.set(left.text, rhs.kind);
          }
        }
      }
    }
    for (const child of safeNamedChildren(node)) {
      walkAssignments(child, depth + 1);
    }
  };

  walkAssignments(bodyNode, 0);
  return env;
}

function containsMidHalvingExpression(bodyNode: SyntaxNode): boolean {
  let found = false;

  const walk = (node: SyntaxNode, depth: number): void => {
    if (found || depth > MAX_AST_DEPTH || isErrorNode(node) || SKIP_SCOPE_TYPES.has(node.type)) {
      return;
    }
    if (node.type === 'binary_operator') {
      const op = safeChildForField(node, 'operator');
      const right = safeChildForField(node, 'right');
      if (
        op &&
        (op.text === '//' || op.text === '/' || op.text === '>>') &&
        isNumericLiteral(right)
      ) {
        found = true;
        return;
      }
    }
    for (const child of safeNamedChildren(node)) {
      walk(child, depth + 1);
    }
  };

  walk(bodyNode, 0);
  return found;
}

function collectIdentifiers(node: SyntaxNode | null, out: Set<string>, depth = 0): void {
  if (!node || depth > MAX_AST_DEPTH || isErrorNode(node)) {
    return;
  }
  if (node.type === 'identifier') {
    out.add(node.text);
    return;
  }
  for (const child of safeNamedChildren(node)) {
    collectIdentifiers(child, out, depth + 1);
  }
}

function isHalvingOrDoublingAugmented(opText: string, right: SyntaxNode | null): boolean {
  if (!right || !isNumericLiteral(right)) {
    return false;
  }
  return (
    opText === '//=' ||
    opText === '/=' ||
    opText === '>>=' ||
    opText === '*=' ||
    opText === '<<='
  );
}

function isLogarithmicWhile(
  whileNode: SyntaxNode,
  bodyNode: SyntaxNode,
  bodyHasMidHalving: boolean
): boolean {
  const condition = safeChildForField(whileNode, 'condition');
  const condVars = new Set<string>();
  collectIdentifiers(condition, condVars);
  if (condVars.size === 0) {
    return false;
  }

  let foundLogUpdate = false;

  const walk = (node: SyntaxNode, depth: number): void => {
    if (
      foundLogUpdate ||
      depth > MAX_AST_DEPTH ||
      isErrorNode(node) ||
      SKIP_SCOPE_TYPES.has(node.type)
    ) {
      return;
    }

    if (node.type === 'augmented_assignment') {
      const left = safeChildForField(node, 'left');
      const op = safeChildForField(node, 'operator');
      const right = safeChildForField(node, 'right');
      if (left?.type === 'identifier' && condVars.has(left.text) && op) {
        if (isHalvingOrDoublingAugmented(op.text, right)) {
          foundLogUpdate = true;
          return;
        }
      }
    } else if (node.type === 'assignment') {
      const left = safeChildForField(node, 'left');
      const right = safeChildForField(node, 'right');
      if (left?.type === 'identifier' && condVars.has(left.text) && right) {
        if (right.type === 'binary_operator') {
          const rhsLeft = safeChildForField(right, 'left');
          const op = safeChildForField(right, 'operator');
          const rhsRight = safeChildForField(right, 'right');
          const isSameVarScale =
            rhsLeft?.type === 'identifier' &&
            rhsLeft.text === left.text &&
            op &&
            (op.text === '//' ||
              op.text === '/' ||
              op.text === '>>' ||
              op.text === '*' ||
              op.text === '<<') &&
            isNumericLiteral(rhsRight);
          if (isSameVarScale) {
            foundLogUpdate = true;
            return;
          }
          // Binary search pattern: low = mid + 1 / high = mid - 1
          if (
            bodyHasMidHalving &&
            op &&
            (op.text === '+' || op.text === '-') &&
            rhsLeft?.type === 'identifier' &&
            /mid/i.test(rhsLeft.text)
          ) {
            foundLogUpdate = true;
            return;
          }
        }
      }
    }

    for (const child of safeNamedChildren(node)) {
      walk(child, depth + 1);
    }
  };

  walk(bodyNode, 0);
  return foundLogUpdate;
}

function isGeneratorDirectlyConsumed(genNode: SyntaxNode): boolean {
  let parent = genNode.parent;
  if (!parent) {
    return false;
  }

  // Unwrap enclosing argument_list directly from a call expression.
  if (parent.type === 'argument_list') {
    const callNode = parent.parent;
    if (callNode?.type !== 'call') {
      return false;
    }
    const fn = safeChildForField(callNode, 'function');
    if (fn?.type === 'identifier' && GENERATOR_CONSUMING_BUILTINS.has(fn.text)) {
      return true;
    }
    if (fn?.type === 'attribute') {
      const attr = safeChildForField(fn, 'attribute');
      if (attr?.text === 'join') {
        return true;
      }
    }
    return false;
  }

  if (parent.type === 'call') {
    const fn = safeChildForField(parent, 'function');
    if (fn?.type === 'identifier' && GENERATOR_CONSUMING_BUILTINS.has(fn.text)) {
      return true;
    }
    if (fn?.type === 'attribute') {
      const attr = safeChildForField(fn, 'attribute');
      if (attr?.text === 'join') {
        return true;
      }
    }
    return false;
  }

  if (parent.type === 'for_statement') {
    const right = safeChildForField(parent, 'right');
    return right?.id === genNode.id;
  }

  if (parent.type === 'parenthesized_expression') {
    return isGeneratorDirectlyConsumed(parent);
  }

  return false;
}

function isComprehensionDirectArg(callNode: SyntaxNode): boolean {
  const argsNode = safeChildForField(callNode, 'arguments');
  const args = safeNamedChildren(argsNode).filter((child) => !isErrorNode(child));
  if (args.length !== 1) {
    return false;
  }
  const arg = args[0];
  return COMPREHENSION_TYPES.has(arg.type);
}

function isInComparisonOperator(node: SyntaxNode): boolean {
  const text = node.text.trim().replace(/\s+/g, ' ');
  return text === 'in' || text === 'not in';
}

function analyzeStatement(
  node: SyntaxNode,
  loopDepth: number,
  astDepth: number,
  ctx: AnalysisContext
): void {
  if (astDepth > MAX_AST_DEPTH || isErrorNode(node)) {
    return;
  }
  if (SKIP_SCOPE_TYPES.has(node.type)) {
    return;
  }

  const line = node.startPosition.row;

  // 1. for / async for loops
  if (node.type === 'for_statement') {
    const right = safeChildForField(node, 'right');
    const body = safeChildForField(node, 'body');
    const isConst = isConstantIterable(right);

    if (isConst) {
      addReason(ctx, line, 'O(1)', 'for-Schleife mit konstanter Länge (O(1)).');
      if (right) {
        analyzeStatement(right, loopDepth, astDepth + 1, ctx);
      }
      if (body) {
        analyzeStatement(body, loopDepth, astDepth + 1, ctx);
      }
    } else {
      const nextDepth = loopDepth + 1;
      const contrib = degreeToBigO(nextDepth);
      bumpWork(ctx, contrib);
      addReason(
        ctx,
        line,
        contrib,
        nextDepth > 1
          ? `Verschachtelte for-Schleife (Tiefe ${nextDepth}).`
          : 'for-Schleife über Eingabe.'
      );
      if (right) {
        analyzeStatement(right, loopDepth, astDepth + 1, ctx);
      }
      if (body) {
        analyzeStatement(body, nextDepth, astDepth + 1, ctx);
      }
    }

    const elseClause = safeChildForField(node, 'alternative');
    if (elseClause) {
      analyzeStatement(elseClause, loopDepth, astDepth + 1, ctx);
    }
    return;
  }

  // 2. while loops
  if (node.type === 'while_statement') {
    const condition = safeChildForField(node, 'condition');
    const body = safeChildForField(node, 'body');
    const elseClause = safeChildForField(node, 'alternative');
    const isLog = body ? isLogarithmicWhile(node, body, ctx.bodyHasMidHalving) : false;

    if (condition) {
      analyzeStatement(condition, loopDepth, astDepth + 1, ctx);
    }

    if (isLog) {
      const contrib = multiplyWithLoopDepth(loopDepth, true);
      bumpWork(ctx, contrib);
      lowerConfidence(ctx, 'medium');
      addReason(
        ctx,
        line,
        contrib,
        loopDepth >= 2
          ? `Logarithmische while-Schleife in Tiefe ${loopDepth} (≈ O(n^${loopDepth} log n)).`
          : 'while-Schleife mit logarithmischer Variablenänderung (Halbierung/Verdopplung).'
      );
      if (body) {
        analyzeStatement(body, loopDepth, astDepth + 1, ctx);
      }
    } else {
      const nextDepth = loopDepth + 1;
      const contrib = degreeToBigO(nextDepth);
      bumpWork(ctx, contrib);
      lowerConfidence(ctx, 'medium');
      addReason(
        ctx,
        line,
        contrib,
        nextDepth > 1
          ? `Verschachtelte while-Schleife (Tiefe ${nextDepth}, Abbruch heuristisch als O(n) gewertet).`
          : 'while-Schleife (Abbruch heuristisch als O(n) gewertet).'
      );
      if (body) {
        analyzeStatement(body, nextDepth, astDepth + 1, ctx);
      }
    }

    if (elseClause) {
      analyzeStatement(elseClause, loopDepth, astDepth + 1, ctx);
    }
    return;
  }

  // 3. Comprehensions & generator expressions
  if (COMPREHENSION_TYPES.has(node.type)) {
    const isGenerator = node.type === 'generator_expression';
    const consumed = !isGenerator || isGeneratorDirectlyConsumed(node);

    const clauses = safeNamedChildren(node).filter((c) => c.type === 'for_in_clause');
    let addedDepth = 0;
    for (const clause of clauses) {
      const right = safeChildForField(clause, 'right');
      if (!isConstantIterable(right)) {
        addedDepth += 1;
      }
    }

    if (isGenerator && !consumed) {
      lowerConfidence(ctx, 'medium');
      addReason(
        ctx,
        line,
        'O(1)',
        'Generator-Expression wird lokal nicht konsumiert (O(1) bei Erstellung, O(n) bei Konsum).'
      );
      for (const child of safeNamedChildren(node)) {
        analyzeStatement(child, loopDepth, astDepth + 1, ctx);
      }
      return;
    }

    const nextDepth = loopDepth + addedDepth;
    if (addedDepth > 0) {
      const contrib = degreeToBigO(nextDepth);
      bumpWork(ctx, contrib);
      addReason(
        ctx,
        line,
        contrib,
        `${isGenerator ? 'Konsumierte Generator-Expression' : 'Comprehension'} mit ${addedDepth} ${
          addedDepth === 1 ? 'Schleifenklausel' : 'Schleifenklauseln'
        } (Tiefe ${nextDepth}).`
      );
    } else {
      addReason(
        ctx,
        line,
        'O(1)',
        `${isGenerator ? 'Generator-Expression' : 'Comprehension'} mit konstanter Länge (O(1)).`
      );
    }

    for (const child of safeNamedChildren(node)) {
      analyzeStatement(child, nextDepth, astDepth + 1, ctx);
    }
    return;
  }

  // 4. `in` / `not in` membership checks
  if (node.type === 'comparison_operator') {
    const children = node.children ?? [];
    for (let i = 0; i < children.length; i++) {
      const token = children[i];
      if (!token.isNamed && isInComparisonOperator(token)) {
        const containerNode = children.slice(i + 1).find((c) => c.isNamed) ?? null;
        const classification = classifyExpressionContainer(containerNode, ctx.containerEnv);

        if (classification.kind === 'linear') {
          const nextDepth = loopDepth + 1;
          const contrib = degreeToBigO(nextDepth);
          bumpWork(ctx, contrib);
          if (classification.source === 'assignment') {
            lowerConfidence(ctx, 'medium');
          }
          addReason(
            ctx,
            line,
            contrib,
            nextDepth > 1
              ? `Lineare Membership-Prüfung ('in') auf list/tuple/str in Schleifentiefe ${loopDepth}.`
              : `Lineare Membership-Prüfung ('in') auf list/tuple/str.`
          );
        } else if (classification.kind === 'unknown') {
          if (loopDepth >= 1) {
            lowerConfidence(ctx, 'low');
            addReason(
              ctx,
              line,
              degreeToBigO(loopDepth),
              `'in' auf unbekanntem Container in Schleife: O(n^${loopDepth + 1}) falls list/tuple, O(n^${loopDepth}) falls set/dict.`
            );
          } else {
            lowerConfidence(ctx, 'medium');
            addReason(
              ctx,
              line,
              'O(1)',
              `'in' auf unbekanntem Container: O(n) falls list/tuple, O(1) falls set/dict.`
            );
          }
        }
      }
    }
  }

  // 5. Known calls: sorted / .sort / linear builtins / linear list methods
  if (node.type === 'call') {
    const fn = safeChildForField(node, 'function');
    const argsNode = safeChildForField(node, 'arguments');
    const args = safeNamedChildren(argsNode).filter((child) => !isErrorNode(child));

    if (fn?.type === 'identifier' && fn.text === 'sorted') {
      const contrib =
        loopDepth === 0 ? 'O(n log n)' : degreeToBigO(loopDepth + 1);
      bumpWork(ctx, contrib);
      addReason(
        ctx,
        line,
        contrib,
        loopDepth === 0
          ? 'sorted() hat O(n log n).'
          : loopDepth === 1
            ? 'sorted() in Schleife (≈ O(n² log n)).'
            : `sorted() in Schleifentiefe ${loopDepth}.`
      );
    } else if (fn?.type === 'attribute') {
      const obj = safeChildForField(fn, 'object');
      const attr = safeChildForField(fn, 'attribute');
      const methodName = attr?.text ?? '';

      if (methodName === 'sort') {
        const contrib =
          loopDepth === 0 ? 'O(n log n)' : degreeToBigO(loopDepth + 1);
        bumpWork(ctx, contrib);
        addReason(
          ctx,
          line,
          contrib,
          loopDepth === 0
            ? '.sort() hat O(n log n).'
            : loopDepth === 1
              ? '.sort() in Schleife (≈ O(n² log n)).'
              : `.sort() in Schleifentiefe ${loopDepth}.`
        );
      } else if (
        (methodName === 'insert' || methodName === 'pop') &&
        args.length > 0 &&
        isZeroInteger(args[0])
      ) {
        const objInfo = classifyExpressionContainer(obj, ctx.containerEnv);
        if (objInfo.kind !== 'hash') {
          const nextDepth = loopDepth + 1;
          const contrib = degreeToBigO(nextDepth);
          bumpWork(ctx, contrib);
          lowerConfidence(ctx, 'medium');
          addReason(
            ctx,
            line,
            contrib,
            `.${methodName}(0, ...) verschiebt Elemente linear (O(n)).`
          );
        }
      } else if (LINEAR_LIST_METHODS.has(methodName)) {
        const objInfo = classifyExpressionContainer(obj, ctx.containerEnv);
        if (objInfo.kind === 'linear') {
          const nextDepth = loopDepth + 1;
          const contrib = degreeToBigO(nextDepth);
          bumpWork(ctx, contrib);
          lowerConfidence(ctx, 'medium');
          addReason(
            ctx,
            line,
            contrib,
            `.${methodName}(...) auf Sequenz ist linear (O(n)).`
          );
        }
      }
    } else if (
      fn?.type === 'identifier' &&
      LINEAR_BUILTINS.has(fn.text) &&
      !isComprehensionDirectArg(node)
    ) {
      // Single-arg sequence builtins (sum/min/max/any/all) iterate linearly unless wrapping a comprehension we already count.
      if (args.length === 1 && !isConstantIterable(args[0])) {
        const nextDepth = loopDepth + 1;
        const contrib = degreeToBigO(nextDepth);
        bumpWork(ctx, contrib);
        lowerConfidence(ctx, 'medium');
        addReason(
          ctx,
          line,
          contrib,
          `${fn.text}(...) durchläuft die Eingabe linear.`
        );
      }
    }
  }

  // 6. Slicing inside loops
  if (node.type === 'subscript' && loopDepth >= 1) {
    const hasSlice = safeNamedChildren(node).some((child) => child.type === 'slice');
    if (hasSlice) {
      const nextDepth = loopDepth + 1;
      const contrib = degreeToBigO(nextDepth);
      bumpWork(ctx, contrib);
      lowerConfidence(ctx, 'medium');
      addReason(
        ctx,
        line,
        contrib,
        `Slicing innerhalb einer Schleife (Tiefe ${loopDepth}) kopiert linear.`
      );
    }
  }

  for (const child of safeNamedChildren(node)) {
    analyzeStatement(child, loopDepth, astDepth + 1, ctx);
  }
}

function isDirectSelfCall(
  callNode: SyntaxNode,
  functionName: string,
  isMethod: boolean
): boolean {
  const fn = safeChildForField(callNode, 'function');
  if (!fn || isErrorNode(fn)) {
    return false;
  }
  if (fn.type === 'identifier') {
    return fn.text === functionName;
  }
  if (isMethod && fn.type === 'attribute') {
    const obj = safeChildForField(fn, 'object');
    const attr = safeChildForField(fn, 'attribute');
    return (
      obj?.type === 'identifier' &&
      (obj.text === 'self' || obj.text === 'cls') &&
      attr?.text === functionName
    );
  }
  return false;
}

function callHasHalvingArgument(callNode: SyntaxNode, bodyHasMidHalving: boolean): boolean {
  const argsNode = safeChildForField(callNode, 'arguments');
  if (!argsNode) {
    return false;
  }

  let found = false;
  const walk = (node: SyntaxNode, depth: number): void => {
    if (found || depth > MAX_AST_DEPTH || isErrorNode(node)) {
      return;
    }
    if (node.type === 'binary_operator') {
      const op = safeChildForField(node, 'operator');
      const left = safeChildForField(node, 'left');
      if (op && (op.text === '//' || op.text === '/' || op.text === '>>')) {
        found = true;
        return;
      }
      if (
        bodyHasMidHalving &&
        op &&
        (op.text === '+' || op.text === '-') &&
        left?.type === 'identifier' &&
        /mid/i.test(left.text)
      ) {
        found = true;
        return;
      }
    }
    if (node.type === 'slice') {
      const ids = new Set<string>();
      collectIdentifiers(node, ids);
      for (const id of ids) {
        if (/mid/i.test(id)) {
          found = true;
          return;
        }
      }
    }
    for (const child of safeNamedChildren(node)) {
      walk(child, depth + 1);
    }
  };

  walk(argsNode, 0);
  return found;
}

function analyzeRecursionNode(
  node: SyntaxNode,
  inLoop: boolean,
  astDepth: number,
  functionName: string,
  isMethod: boolean,
  bodyHasMidHalving: boolean
): RecursionSummary {
  if (astDepth > MAX_AST_DEPTH || isErrorNode(node) || SKIP_SCOPE_TYPES.has(node.type)) {
    return { branchFactor: 0, inLoop: false, hasHalving: false, firstLine: null };
  }

  const mergeMax = (a: RecursionSummary, b: RecursionSummary): RecursionSummary => ({
    branchFactor: Math.max(a.branchFactor, b.branchFactor),
    inLoop: a.inLoop || b.inLoop,
    hasHalving: a.hasHalving || b.hasHalving,
    firstLine:
      a.firstLine === null
        ? b.firstLine
        : b.firstLine === null
          ? a.firstLine
          : Math.min(a.firstLine, b.firstLine),
  });

  const mergeSum = (a: RecursionSummary, b: RecursionSummary): RecursionSummary => ({
    branchFactor: a.branchFactor + b.branchFactor,
    inLoop: a.inLoop || b.inLoop,
    hasHalving: a.hasHalving || b.hasHalving,
    firstLine:
      a.firstLine === null
        ? b.firstLine
        : b.firstLine === null
          ? a.firstLine
          : Math.min(a.firstLine, b.firstLine),
  });

  if (node.type === 'call' && isDirectSelfCall(node, functionName, isMethod)) {
    const argsSummary = analyzeRecursionNode(
      safeChildForField(node, 'arguments') ?? node,
      inLoop,
      astDepth + 1,
      functionName,
      isMethod,
      bodyHasMidHalving
    );
    const hasArgSelfCall = argsSummary.branchFactor > 0;
    const base: RecursionSummary = {
      branchFactor: 1,
      inLoop,
      hasHalving: callHasHalvingArgument(node, bodyHasMidHalving),
      firstLine: node.startPosition.row,
    };
    return hasArgSelfCall ? mergeSum(base, argsSummary) : base;
  }

  // Exclusive branches use max instead of sum.
  if (node.type === 'if_statement') {
    const condition = safeChildForField(node, 'condition');
    const consequence = safeChildForField(node, 'consequence');
    const condSummary = condition
      ? analyzeRecursionNode(condition, inLoop, astDepth + 1, functionName, isMethod, bodyHasMidHalving)
      : { branchFactor: 0, inLoop: false, hasHalving: false, firstLine: null };

    let branchSummary = consequence
      ? analyzeRecursionNode(consequence, inLoop, astDepth + 1, functionName, isMethod, bodyHasMidHalving)
      : { branchFactor: 0, inLoop: false, hasHalving: false, firstLine: null };

    for (const alt of safeNamedChildren(node)) {
      if (alt.type === 'elif_clause' || alt.type === 'else_clause') {
        const altSummary = analyzeRecursionNode(
          alt,
          inLoop,
          astDepth + 1,
          functionName,
          isMethod,
          bodyHasMidHalving
        );
        branchSummary = mergeMax(branchSummary, altSummary);
      }
    }

    return mergeSum(condSummary, branchSummary);
  }

  if (node.type === 'match_statement') {
    const subject = safeChildForField(node, 'subject');
    const subjectSummary = subject
      ? analyzeRecursionNode(subject, inLoop, astDepth + 1, functionName, isMethod, bodyHasMidHalving)
      : { branchFactor: 0, inLoop: false, hasHalving: false, firstLine: null };
    const body = safeChildForField(node, 'body');
    let maxCase: RecursionSummary = { branchFactor: 0, inLoop: false, hasHalving: false, firstLine: null };
    for (const caseNode of safeNamedChildren(body)) {
      const caseSummary = analyzeRecursionNode(
        caseNode,
        inLoop,
        astDepth + 1,
        functionName,
        isMethod,
        bodyHasMidHalving
      );
      maxCase = mergeMax(maxCase, caseSummary);
    }
    return mergeSum(subjectSummary, maxCase);
  }

  if (node.type === 'conditional_expression') {
    const parts = safeNamedChildren(node);
    const bodyPart = parts[0];
    const testPart = parts[1];
    const elsePart = parts[2];
    const bodySummary = bodyPart
      ? analyzeRecursionNode(bodyPart, inLoop, astDepth + 1, functionName, isMethod, bodyHasMidHalving)
      : { branchFactor: 0, inLoop: false, hasHalving: false, firstLine: null };
    const elseSummary = elsePart
      ? analyzeRecursionNode(elsePart, inLoop, astDepth + 1, functionName, isMethod, bodyHasMidHalving)
      : { branchFactor: 0, inLoop: false, hasHalving: false, firstLine: null };
    const testSummary = testPart
      ? analyzeRecursionNode(testPart, inLoop, astDepth + 1, functionName, isMethod, bodyHasMidHalving)
      : { branchFactor: 0, inLoop: false, hasHalving: false, firstLine: null };
    return mergeSum(testSummary, mergeMax(bodySummary, elseSummary));
  }

  const nextInLoop =
    inLoop ||
    node.type === 'for_statement' ||
    node.type === 'while_statement' ||
    COMPREHENSION_TYPES.has(node.type);

  let total: RecursionSummary = { branchFactor: 0, inLoop: false, hasHalving: false, firstLine: null };
  for (const child of safeNamedChildren(node)) {
    // Avoid double-counting when we already handled a call's arguments above.
    if (node.type === 'call' && child.type === 'arguments' && isDirectSelfCall(node, functionName, isMethod)) {
      continue;
    }
    const childSummary = analyzeRecursionNode(
      child,
      nextInLoop,
      astDepth + 1,
      functionName,
      isMethod,
      bodyHasMidHalving
    );
    total = mergeSum(total, childSummary);
  }
  return total;
}

function combineLinearRecursionWithWork(work: BigO): BigO {
  switch (work) {
    case 'O(1)':
      return 'O(n)';
    case 'O(log n)':
      return 'O(n log n)';
    case 'O(n)':
      return 'O(n²)';
    case 'O(n log n)':
      return 'O(n²)';
    case 'O(n²)':
      return 'O(n³)';
    case 'O(n³)':
    case 'O(n^k)':
      return 'O(n^k)';
    case 'O(2^n)':
      return 'O(2^n)';
  }
}

function computeHintPosition(fnNode: SyntaxNode, lines: string[]): SourcePosition {
  const bodyNode = safeChildForField(fnNode, 'body');
  let targetPos = fnNode.startPosition;

  // Prefer immediately after the ":" token of the function signature.
  const colonToken = (fnNode.children ?? []).find(
    (child) => !child.isNamed && child.text === ':' && (!bodyNode || child.startIndex <= bodyNode.startIndex)
  );
  if (colonToken) {
    targetPos = colonToken.endPosition;
  } else {
    const anchor =
      safeChildForField(fnNode, 'return_type') ??
      safeChildForField(fnNode, 'parameters') ??
      safeChildForField(fnNode, 'name');
    if (anchor) {
      targetPos = anchor.endPosition;
    }
  }

  const lineIndex = Math.max(0, Math.min(targetPos.row, Math.max(0, lines.length - 1)));
  const lineLength = lines[lineIndex]?.length ?? targetPos.column;
  return {
    line: lineIndex,
    character: Math.max(0, Math.min(targetPos.column, lineLength)),
  };
}

function isAsyncFunction(fnNode: SyntaxNode): boolean {
  return (fnNode.children ?? []).some((child) => !child.isNamed && child.text === 'async');
}

function bodyHasValidStatement(bodyNode: SyntaxNode): boolean {
  const children = safeNamedChildren(bodyNode);
  return children.some((child) => !isErrorNode(child));
}

function normalizeReasons(reasons: ComplexityReason[]): ComplexityReason[] {
  const seen = new Set<string>();
  const unique: ComplexityReason[] = [];

  for (const reason of reasons) {
    const key = `${reason.line}|${reason.contribution}|${reason.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(reason);
    }
  }

  unique.sort((a, b) => {
    if (a.line !== b.line) {
      return a.line - b.line;
    }
    const orderDiff = BIG_O_ORDER[b.contribution] - BIG_O_ORDER[a.contribution];
    if (orderDiff !== 0) {
      return orderDiff;
    }
    return a.message.localeCompare(b.message);
  });

  return unique;
}

function analyzeSingleFunction(
  candidate: FunctionCandidate,
  lines: string[]
): ComplexityFinding | null {
  const fnNode = candidate.node;
  const nameNode = safeChildForField(fnNode, 'name');
  const bodyNode = safeChildForField(fnNode, 'body');

  // Skip incomplete declarations lacking a valid name or non-error body.
  if (!nameNode || isErrorNode(nameNode) || !bodyNode || !bodyHasValidStatement(bodyNode)) {
    return null;
  }

  const functionName = nameNode.text.trim();
  if (!functionName) {
    return null;
  }

  const ctx: AnalysisContext = {
    functionName,
    isMethod: candidate.isMethod,
    containerEnv: collectContainerEnv(fnNode, bodyNode),
    bodyHasMidHalving: containsMidHalvingExpression(bodyNode),
    reasons: [],
    localWork: 'O(1)',
    confidence: 'high',
    isPartial: fnNode.hasError,
  };

  // Analyze iterative & pattern-based work.
  analyzeStatement(bodyNode, 0, 0, ctx);

  // Analyze direct recursion (def / async def).
  const recursion = analyzeRecursionNode(
    bodyNode,
    false,
    0,
    functionName,
    candidate.isMethod,
    ctx.bodyHasMidHalving
  );

  let finalBigO = ctx.localWork;
  if (recursion.branchFactor > 0) {
    const recLine = recursion.firstLine ?? fnNode.startPosition.row;
    if (recursion.inLoop) {
      finalBigO = maxBigO(finalBigO, 'O(2^n)');
      lowerConfidence(ctx, 'low');
      addReason(
        ctx,
        recLine,
        'O(2^n)',
        `Direkte Rekursion innerhalb einer Schleife für ${functionName} (heuristisch exponentiell).`
      );
    } else if (recursion.branchFactor >= 2 && recursion.hasHalving) {
      const dcBigO =
        ctx.localWork === 'O(1)'
          ? 'O(n)'
          : ctx.localWork === 'O(n)'
            ? 'O(n log n)'
            : ctx.localWork;
      finalBigO = maxBigO(finalBigO, dcBigO);
      lowerConfidence(ctx, 'low');
      addReason(
        ctx,
        recLine,
        dcBigO,
        `Verzweigte Rekursion mit Halbierung (Divide-and-Conquer-Heuristik, b=${recursion.branchFactor}).`
      );
    } else if (recursion.branchFactor >= 2) {
      finalBigO = maxBigO(finalBigO, 'O(2^n)');
      lowerConfidence(ctx, 'medium');
      addReason(
        ctx,
        recLine,
        'O(2^n)',
        `Verzweigte direkte Rekursion ohne Halbierung (b=${recursion.branchFactor}).`
      );
    } else if (recursion.hasHalving) {
      const logRec = ctx.localWork === 'O(1)' ? 'O(log n)' : ctx.localWork;
      finalBigO = maxBigO(finalBigO, logRec);
      lowerConfidence(ctx, 'medium');
      addReason(
        ctx,
        recLine,
        logRec,
        'Einfache Rekursion mit Halbierung/Teilung des Arguments.'
      );
    } else {
      const linRec = combineLinearRecursionWithWork(ctx.localWork);
      finalBigO = maxBigO(finalBigO, linRec);
      lowerConfidence(ctx, 'medium');
      addReason(
        ctx,
        recLine,
        linRec,
        `Lineare direkte Rekursion (O(n) × lokale Arbeit ${ctx.localWork}).`
      );
    }
  }

  if (ctx.isPartial) {
    lowerConfidence(ctx, 'low');
    addReason(
      ctx,
      fnNode.startPosition.row,
      finalBigO,
      'Syntaxfehler/unvollständiger Code in dieser Funktion — Schätzung ist partiell.'
    );
  }

  const range: SourceRange = {
    startLine: fnNode.startPosition.row,
    startChar: fnNode.startPosition.column,
    endLine: fnNode.endPosition.row,
    endChar: fnNode.endPosition.column,
  };

  return {
    id: `${functionName}@${range.startLine}:${range.startChar}`,
    functionName,
    isAsync: isAsyncFunction(fnNode),
    isMethod: candidate.isMethod,
    range,
    hintPosition: computeHintPosition(fnNode, lines),
    bigO: finalBigO,
    reasons: normalizeReasons(ctx.reasons),
    confidence: ctx.confidence,
    isPartial: ctx.isPartial,
  };
}

function collectFunctions(root: SyntaxNode): FunctionCandidate[] {
  const candidates: FunctionCandidate[] = [];

  const walk = (node: SyntaxNode, inClassBody: boolean, depth: number): void => {
    if (depth > MAX_AST_DEPTH) {
      return;
    }

    if (node.type === 'function_definition') {
      candidates.push({ node, isMethod: inClassBody });
      const body = safeChildForField(node, 'body');
      if (body) {
        walk(body, false, depth + 1);
      }
      return;
    }

    if (node.type === 'class_definition') {
      const body = safeChildForField(node, 'body');
      if (body) {
        walk(body, true, depth + 1);
      }
      return;
    }

    for (const child of safeNamedChildren(node)) {
      walk(child, inClassBody, depth + 1);
    }
  };

  walk(root, false, 0);
  return candidates;
}

/**
 * Pure, deterministic heuristic analyzer for a Python Tree-sitter syntax tree.
 */
export function analyzePythonTree(tree: Parser.Tree, source: string): ComplexityFinding[] {
  if (!tree?.rootNode) {
    return [];
  }

  const lines = source.split(/\r?\n/);
  const candidates = collectFunctions(tree.rootNode);
  const findings: ComplexityFinding[] = [];

  for (const candidate of candidates) {
    try {
      const finding = analyzeSingleFunction(candidate, lines);
      if (finding) {
        findings.push(finding);
      }
    } catch {
      // Defensive per-function isolation: never let one malformed node break the file.
    }
  }

  findings.sort((a, b) => {
    if (a.range.startLine !== b.range.startLine) {
      return a.range.startLine - b.range.startLine;
    }
    if (a.range.startChar !== b.range.startChar) {
      return a.range.startChar - b.range.startChar;
    }
    if (a.range.endLine !== b.range.endLine) {
      return a.range.endLine - b.range.endLine;
    }
    const nameDiff = a.functionName.localeCompare(b.functionName);
    if (nameDiff !== 0) {
      return nameDiff;
    }
    return compareBigO(a.bigO, b.bigO);
  });

  return findings;
}
