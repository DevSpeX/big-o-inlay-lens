import * as vscode from 'vscode';
import type Parser from 'web-tree-sitter';
import type {
  BigO,
  ComplexityConfidence,
  ComplexityFinding,
  ComplexityReason,
  ComplexityResult,
  LanguageAnalyzer,
  SourcePosition,
  SourceRange,
} from '../types';

export type {
  BigO,
  ComplexityConfidence,
  ComplexityFinding,
  ComplexityReason,
  ComplexityResult,
  LanguageAnalyzer,
  SourcePosition,
  SourceRange,
};

/**
 * Relative path segments from extensionUri to the bundled WASM directory.
 * Avoids any hardcoded absolute paths across OSes and install locations.
 */
export const WASM_ASSET_SEGMENTS = ['dist', 'assets'] as const;
export const TREE_SITTER_RUNTIME_WASM = 'tree-sitter.wasm';

/**
 * Plugin contract for language analyzers.
 * New languages implement this interface and register themselves with the registry
 * without modifying the core engine, cache, or UI providers.
 */
export interface LanguagePlugin extends LanguageAnalyzer {
  readonly displayName?: string;
  readonly fileExtensions?: readonly string[];
  supports?(document: vscode.TextDocument): boolean;
  parse?(source: string, extensionUri: vscode.Uri): Promise<Parser.Tree>;
  dispose?(): void;
}

/**
 * Resolves a bundled WASM asset relative to `context.extensionUri`.
 */
export function resolveWasmAssetUri(
  extensionUri: vscode.Uri,
  fileName: string
): vscode.Uri {
  return vscode.Uri.joinPath(extensionUri, ...WASM_ASSET_SEGMENTS, fileName);
}

/**
 * Resolves the bundled `web-tree-sitter` runtime WASM relative to `context.extensionUri`.
 */
export function resolveRuntimeWasmUri(extensionUri: vscode.Uri): vscode.Uri {
  return resolveWasmAssetUri(extensionUri, TREE_SITTER_RUNTIME_WASM);
}

/**
 * Central registry decoupling core/UI layers from language-specific AST analyzers.
 */
export class LanguageRegistry {
  private readonly plugins = new Map<string, LanguagePlugin>();

  register(plugin: LanguagePlugin, options?: { override?: boolean }): void {
    const id = plugin.languageId;
    if (this.plugins.has(id) && !options?.override) {
      throw new Error(`Language plugin "${id}" is already registered.`);
    }
    this.plugins.set(id, plugin);
  }

  unregister(languageId: string): boolean {
    return this.plugins.delete(languageId);
  }

  get(languageId: string): LanguagePlugin | undefined {
    return this.plugins.get(languageId);
  }

  has(languageId: string): boolean {
    return this.plugins.has(languageId);
  }

  getAll(): readonly LanguagePlugin[] {
    return Array.from(this.plugins.values());
  }

  getSupportedLanguageIds(): string[] {
    return Array.from(this.plugins.keys());
  }

  getDocumentSelectors(
    enabledLanguageIds?: readonly string[]
  ): vscode.DocumentFilter[] {
    const enabledSet = enabledLanguageIds ? new Set(enabledLanguageIds) : undefined;
    const selectors: vscode.DocumentFilter[] = [];

    for (const plugin of this.plugins.values()) {
      if (enabledSet && !enabledSet.has(plugin.languageId)) {
        continue;
      }
      selectors.push({ language: plugin.languageId, scheme: 'file' });
      selectors.push({ language: plugin.languageId, scheme: 'untitled' });
    }

    return selectors;
  }

  resolveGrammarWasmUri(
    extensionUri: vscode.Uri,
    languageId: string
  ): vscode.Uri | undefined {
    const plugin = this.plugins.get(languageId);
    if (!plugin) {
      return undefined;
    }
    return resolveWasmAssetUri(extensionUri, plugin.wasmFile);
  }
}

export const languageRegistry = new LanguageRegistry();
