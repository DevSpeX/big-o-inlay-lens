import * as vscode from 'vscode';
import Parser from 'web-tree-sitter';
import { resolveRuntimeWasmUri, resolveWasmAssetUri } from '../registry';

export const PYTHON_WASM_FILE = 'tree-sitter-python.wasm';

const RUNTIME_INIT_SYMBOL = Symbol.for('bigOLens.webTreeSitterInitPromise');

type GlobalWithTreeSitterInit = typeof globalThis & {
  [RUNTIME_INIT_SYMBOL]?: Promise<void>;
};

/**
 * Process-wide singleton initializer for the `web-tree-sitter` WASM runtime.
 * Concurrent callers share the exact same promise, avoiding race conditions when
 * multiple documents are opened simultaneously.
 */
export function ensureTreeSitterRuntime(extensionUri: vscode.Uri): Promise<void> {
  const globalState = globalThis as GlobalWithTreeSitterInit;
  const existing = globalState[RUNTIME_INIT_SYMBOL];
  if (existing) {
    return existing;
  }

  const runtimeUri = resolveRuntimeWasmUri(extensionUri);
  const initPromise = Parser.init({
    locateFile: () => runtimeUri.fsPath,
  }).catch((error: unknown) => {
    // Allow a future retry if initialization failed transiently.
    delete globalState[RUNTIME_INIT_SYMBOL];
    throw error;
  });

  globalState[RUNTIME_INIT_SYMBOL] = initPromise;
  return initPromise;
}

/**
 * Lazy WASM parser wrapper for Python using a singleton initialization promise.
 */
export class PythonWasmParser {
  private parserPromise: Promise<Parser> | null = null;
  private parserInstance: Parser | null = null;

  ensureParser(extensionUri: vscode.Uri): Promise<Parser> {
    if (this.parserPromise) {
      return this.parserPromise;
    }

    const promise = (async () => {
      await ensureTreeSitterRuntime(extensionUri);
      const grammarUri = resolveWasmAssetUri(extensionUri, PYTHON_WASM_FILE);
      const language = await Parser.Language.load(grammarUri.fsPath);
      const parser = new Parser();
      parser.setLanguage(language);
      this.parserInstance = parser;
      return parser;
    })().catch((error: unknown) => {
      this.parserPromise = null;
      this.parserInstance?.delete();
      this.parserInstance = null;
      throw error;
    });

    this.parserPromise = promise;
    return promise;
  }

  async parse(source: string, extensionUri: vscode.Uri): Promise<Parser.Tree> {
    const parser = await this.ensureParser(extensionUri);
    return parser.parse(source);
  }

  dispose(): void {
    this.parserInstance?.delete();
    this.parserInstance = null;
    this.parserPromise = null;
  }
}

export const pythonWasmParser = new PythonWasmParser();
