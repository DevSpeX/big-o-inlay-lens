import type * as vscode from 'vscode';
import Parser from 'web-tree-sitter';
import { ensureTreeSitterRuntime } from '../languages/python/parser';
import {
  languageRegistry,
  type LanguagePlugin,
  type LanguageRegistry,
} from '../languages/registry';
import { BIG_O_ORDER, type ComplexityFinding, type ComplexityReason } from '../types';
import { ComplexityCache } from './cache';

const DEFAULT_MAX_FILE_SIZE_KB = 200;

export interface ComplexityEngineOptions {
  extensionUri: vscode.Uri;
  registry?: LanguageRegistry;
  cache?: ComplexityCache;
  outputChannel?: vscode.OutputChannel;
  maxFileSizeKB?: number;
  onWasmError?: (languageId: string, error: unknown) => void;
}

export interface AnalyzeOptions {
  maxFileSizeKB?: number;
}

function sortReasonsDeterministically(reasons: ComplexityReason[]): ComplexityReason[] {
  return reasons.slice().sort((a, b) => {
    if (a.line !== b.line) {
      return a.line - b.line;
    }
    const orderDiff = BIG_O_ORDER[b.contribution] - BIG_O_ORDER[a.contribution];
    if (orderDiff !== 0) {
      return orderDiff;
    }
    return a.message.localeCompare(b.message);
  });
}

function sortFindingsDeterministically(
  findings: readonly ComplexityFinding[]
): ComplexityFinding[] {
  return findings
    .map((finding) => ({
      ...finding,
      reasons: sortReasonsDeterministically(finding.reasons),
    }))
    .sort((a, b) => {
      if (a.range.startLine !== b.range.startLine) {
        return a.range.startLine - b.range.startLine;
      }
      if (a.range.startChar !== b.range.startChar) {
        return a.range.startChar - b.range.startChar;
      }
      if (a.range.endLine !== b.range.endLine) {
        return a.range.endLine - b.range.endLine;
      }
      return a.functionName.localeCompare(b.functionName);
    });
}

/**
 * Shared orchestration layer for Big-O analysis across all registered languages.
 * - Uses lazy singleton promises for WASM initialization & language loading.
 * - Deduplicates concurrent analyses for the exact same `uri@version`.
 * - Applies graceful fallback with timestamped logging to the OutputChannel.
 */
export class ComplexityEngine {
  private readonly extensionUri: vscode.Uri;
  private readonly registry: LanguageRegistry;
  private readonly cache: ComplexityCache;
  private readonly outputChannel?: vscode.OutputChannel;
  private readonly defaultMaxFileSizeKB: number;
  private readonly onWasmError?: (languageId: string, error: unknown) => void;

  private readonly genericParserPromises = new Map<string, Promise<Parser>>();
  private readonly genericParserInstances = new Map<string, Parser>();
  private readonly inFlightAnalyses = new Map<string, Promise<ComplexityFinding[]>>();
  private readonly loggedErrors = new Set<string>();
  private disposed = false;

  constructor(options: ComplexityEngineOptions) {
    this.extensionUri = options.extensionUri;
    this.registry = options.registry ?? languageRegistry;
    this.cache = options.cache ?? new ComplexityCache();
    this.outputChannel = options.outputChannel;
    this.defaultMaxFileSizeKB = options.maxFileSizeKB ?? DEFAULT_MAX_FILE_SIZE_KB;
    this.onWasmError = options.onWasmError;
  }

  getCachedFindings(document: vscode.TextDocument): ComplexityFinding[] | undefined {
    if (this.disposed) {
      return undefined;
    }
    return this.cache.get(document.uri.toString(), document.version);
  }

  async analyzeDocument(
    document: vscode.TextDocument,
    token?: vscode.CancellationToken,
    options?: AnalyzeOptions
  ): Promise<ComplexityFinding[]> {
    if (this.disposed || token?.isCancellationRequested) {
      return [];
    }

    const plugin = this.registry.get(document.languageId);
    if (!plugin) {
      return [];
    }
    if (plugin.supports && !plugin.supports(document)) {
      return [];
    }

    const uri = document.uri.toString();
    const version = document.version;

    const cached = this.cache.get(uri, version);
    if (cached) {
      return cached;
    }

    const maxFileSizeKB = options?.maxFileSizeKB ?? this.defaultMaxFileSizeKB;
    const text = document.getText();
    if (Buffer.byteLength(text, 'utf8') > maxFileSizeKB * 1024) {
      this.logOnce(
        `size-limit:${uri}`,
        `Skipping "${uri}" because it exceeds the ${maxFileSizeKB} KB limit.`
      );
      return [];
    }

    const key = ComplexityCache.makeKey(uri, version);
    let analysisPromise = this.inFlightAnalyses.get(key);
    if (!analysisPromise) {
      // Do not bind the shared in-flight promise to a single caller's token,
      // otherwise cancelling one caller would discard the result for others.
      analysisPromise = this.runAnalysis(plugin, text, uri, version).finally(() => {
        if (this.inFlightAnalyses.get(key) === analysisPromise) {
          this.inFlightAnalyses.delete(key);
        }
      });
      this.inFlightAnalyses.set(key, analysisPromise);
    }

    const findings = await analysisPromise;
    if (token?.isCancellationRequested) {
      return [];
    }
    return findings.slice();
  }

  invalidateDocument(uri: vscode.Uri | string): void {
    const uriString = typeof uri === 'string' ? uri : uri.toString();
    this.cache.deleteByUri(uriString);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    for (const parser of this.genericParserInstances.values()) {
      parser.delete();
    }
    this.genericParserInstances.clear();
    this.genericParserPromises.clear();

    for (const plugin of this.registry.getAll()) {
      plugin.dispose?.();
    }

    this.inFlightAnalyses.clear();
    this.cache.clear();
  }

  private async runAnalysis(
    plugin: LanguagePlugin,
    source: string,
    uri: string,
    version: number
  ): Promise<ComplexityFinding[]> {
    let tree: Parser.Tree | null = null;
    try {
      try {
        tree = await this.parseWithPlugin(plugin, source);
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        const isFirst = this.logErrorOnce(
          `wasm-error:${plugin.languageId}:${detail}`,
          `[${plugin.languageId}] Failed to load WASM or parse document`,
          error
        );
        if (isFirst) {
          this.onWasmError?.(plugin.languageId, error);
        }
        return [];
      }

      if (this.disposed) {
        return [];
      }

      const rawFindings = plugin.analyze(tree, source);
      const findings = sortFindingsDeterministically(rawFindings);
      this.cache.set(uri, version, findings);
      return findings;
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      this.logErrorOnce(
        `analysis-error:${plugin.languageId}:${detail}`,
        `[${plugin.languageId}] Failed to analyze document`,
        error
      );
      return [];
    } finally {
      // Always release WASM heap memory for the syntax tree.
      tree?.delete();
    }
  }

  private async parseWithPlugin(plugin: LanguagePlugin, source: string): Promise<Parser.Tree> {
    if (plugin.parse) {
      return plugin.parse(source, this.extensionUri);
    }

    const parser = await this.ensureGenericParser(plugin);
    return parser.parse(source);
  }

  private ensureGenericParser(plugin: LanguagePlugin): Promise<Parser> {
    const existing = this.genericParserPromises.get(plugin.languageId);
    if (existing) {
      return existing;
    }

    const promise = (async () => {
      await ensureTreeSitterRuntime(this.extensionUri);
      const grammarUri = this.registry.resolveGrammarWasmUri(
        this.extensionUri,
        plugin.languageId
      );
      if (!grammarUri) {
        throw new Error(`No grammar WASM registered for language "${plugin.languageId}".`);
      }

      const language = await Parser.Language.load(grammarUri.fsPath);
      const parser = new Parser();
      parser.setLanguage(language);
      this.genericParserInstances.set(plugin.languageId, parser);
      return parser;
    })().catch((error: unknown) => {
      this.genericParserPromises.delete(plugin.languageId);
      const existingParser = this.genericParserInstances.get(plugin.languageId);
      existingParser?.delete();
      this.genericParserInstances.delete(plugin.languageId);
      throw error;
    });

    this.genericParserPromises.set(plugin.languageId, promise);
    return promise;
  }

  private logOnce(key: string, message: string): void {
    if (this.loggedErrors.has(key)) {
      return;
    }
    this.loggedErrors.add(key);
    this.outputChannel?.appendLine(
      `[${new Date().toISOString()}] [Big-O Inlay Lens] ${message}`
    );
  }

  private logErrorOnce(key: string, context: string, error: unknown): boolean {
    if (this.loggedErrors.has(key)) {
      return false;
    }
    this.loggedErrors.add(key);
    const timestamp = new Date().toISOString();
    const message = error instanceof Error ? error.message : String(error);
    this.outputChannel?.appendLine(
      `[${timestamp}] [Big-O Inlay Lens] ERROR ${context}: ${message}`
    );
    if (error instanceof Error && error.stack) {
      this.outputChannel?.appendLine(error.stack);
    }
    return true;
  }
}
