import type * as vscode from 'vscode';
import type Parser from 'web-tree-sitter';
import type { ComplexityFinding } from '../../types';
import type { LanguagePlugin } from '../registry';
import { PYTHON_WASM_FILE, pythonWasmParser } from './parser';
import { analyzePythonTree } from './rules';

export const pythonPlugin: LanguagePlugin = {
  languageId: 'python',
  displayName: 'Python',
  fileExtensions: ['.py', '.pyi'],
  wasmFile: PYTHON_WASM_FILE,

  parse(source: string, extensionUri: vscode.Uri): Promise<Parser.Tree> {
    return pythonWasmParser.parse(source, extensionUri);
  },

  analyze(tree: Parser.Tree, source: string): ComplexityFinding[] {
    return analyzePythonTree(tree, source);
  },

  dispose(): void {
    pythonWasmParser.dispose();
  },
};

export { PYTHON_WASM_FILE, PythonWasmParser, pythonWasmParser } from './parser';
export { analyzePythonTree } from './rules';
