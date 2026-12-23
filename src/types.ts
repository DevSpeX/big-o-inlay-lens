import type Parser from 'web-tree-sitter';

export type BigO =
  | 'O(1)'
  | 'O(log n)'
  | 'O(n)'
  | 'O(n log n)'
  | 'O(n²)'
  | 'O(n³)'
  | 'O(2^n)'
  | 'O(n^k)';

export const BIG_O_ORDER: Record<BigO, number> = {
  'O(1)': 0,
  'O(log n)': 1,
  'O(n)': 2,
  'O(n log n)': 3,
  'O(n²)': 4,
  'O(n³)': 5,
  'O(n^k)': 6,
  'O(2^n)': 7,
};

export function compareBigO(a: BigO, b: BigO): number {
  return BIG_O_ORDER[a] - BIG_O_ORDER[b];
}

export function maxBigO(a: BigO, b: BigO): BigO {
  return BIG_O_ORDER[a] >= BIG_O_ORDER[b] ? a : b;
}

export type ComplexityConfidence = 'high' | 'medium' | 'low';

export interface SourcePosition {
  line: number; // 0-based
  character: number; // 0-based UTF-16 offset
}

export interface SourceRange {
  startLine: number;
  startChar: number;
  endLine: number;
  endChar: number;
}

export interface ComplexityReason {
  line: number; // 0-based document line
  message: string;
  contribution: BigO;
}

export interface ComplexityFinding {
  id: string; // deterministic: `${functionName}@${range.startLine}:${range.startChar}`
  functionName: string;
  isAsync: boolean;
  isMethod: boolean;
  range: SourceRange;
  hintPosition: SourcePosition;
  bigO: BigO;
  reasons: ComplexityReason[];
  confidence: ComplexityConfidence;
  isPartial: boolean; // true when parse errors occurred inside the function subtree
}

/** Backwards-compatible alias for ComplexityFinding. */
export type ComplexityResult = ComplexityFinding;

export interface BigOLensConfig {
  enabled: boolean;
  showInlayHints: boolean;
  showHoverDetails: boolean;
  minComplexity: BigO;
  maxFileSizeKB: number;
  debounceMs: number;
  enabledLanguages: string[];
}

export interface LanguageAnalyzer {
  readonly languageId: string;
  readonly wasmFile: string; // filename inside dist/assets/, e.g. "tree-sitter-python.wasm"
  analyze(tree: Parser.Tree, source: string): ComplexityFinding[];
}
