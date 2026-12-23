import * as vscode from 'vscode';
import { ComplexityCache } from './core/cache';
import { ComplexityEngine } from './core/complexityEngine';
import { pythonPlugin } from './languages/python';
import { languageRegistry, resolveRuntimeWasmUri } from './languages/registry';
import { BIG_O_ORDER, type BigO, type BigOLensConfig } from './types';
import { BigOHoverProvider } from './ui/hoverProvider';
import { BigOInlayHintsProvider } from './ui/inlayHintsProvider';

const OUTPUT_CHANNEL_NAME = 'Big-O Inlay Lens';
const DEFAULT_MAX_FILE_SIZE_KB = 200;
const DEFAULT_DEBOUNCE_MS = 180;

let activeEngine: ComplexityEngine | undefined;

function isBigO(value: string): value is BigO {
  return Object.prototype.hasOwnProperty.call(BIG_O_ORDER, value);
}

function readConfig(): BigOLensConfig {
  const cfg = vscode.workspace.getConfiguration('bigOLens');
  const rawMin = cfg.get<string>('minComplexity', 'O(1)');
  const rawMaxKB = cfg.get<number>('maxFileSizeKB', DEFAULT_MAX_FILE_SIZE_KB);
  const rawDebounce = cfg.get<number>('debounceMs', DEFAULT_DEBOUNCE_MS);
  const rawLanguages = cfg.get<string[]>('languages.enabled', ['python']);

  return {
    enabled: cfg.get<boolean>('enabled', true),
    showInlayHints: cfg.get<boolean>('showInlayHints', true),
    showHoverDetails: cfg.get<boolean>('showHoverDetails', true),
    minComplexity: isBigO(rawMin) ? rawMin : 'O(1)',
    maxFileSizeKB: Math.max(10, Math.min(2048, Number.isFinite(rawMaxKB) ? rawMaxKB : DEFAULT_MAX_FILE_SIZE_KB)),
    debounceMs: Math.max(0, Math.min(2000, Number.isFinite(rawDebounce) ? rawDebounce : DEFAULT_DEBOUNCE_MS)),
    enabledLanguages: Array.isArray(rawLanguages) ? rawLanguages : ['python'],
  };
}

function logInfo(channel: vscode.OutputChannel, message: string): void {
  channel.appendLine(`[${new Date().toISOString()}] [Big-O Inlay Lens] ${message}`);
}

export function activate(context: vscode.ExtensionContext): void {
  const outputChannel = vscode.window.createOutputChannel(OUTPUT_CHANNEL_NAME);
  context.subscriptions.push(outputChannel);

  // Register v1 language plugins (future languages register here without touching core/UI).
  languageRegistry.register(pythonPlugin, { override: true });

  const cache = new ComplexityCache();
  const notifiedWasmErrors = new Set<string>();

  const engine = new ComplexityEngine({
    extensionUri: context.extensionUri,
    registry: languageRegistry,
    cache,
    outputChannel,
    maxFileSizeKB: readConfig().maxFileSizeKB,
    onWasmError: (languageId, error) => {
      if (notifiedWasmErrors.has(languageId)) {
        return;
      }
      notifiedWasmErrors.add(languageId);
      const detail = error instanceof Error ? error.message : String(error);
      void vscode.window
        .showWarningMessage(
          `Big-O Inlay Lens: Failed to load ${languageId} WASM parser (${detail}).`,
          'Show Output'
        )
        .then((selection) => {
          if (selection === 'Show Output') {
            outputChannel.show(true);
          }
        });
    },
  });
  activeEngine = engine;
  context.subscriptions.push(engine);

  const runtimeUri = resolveRuntimeWasmUri(context.extensionUri);
  logInfo(
    outputChannel,
    `Activated for languages: [${languageRegistry.getSupportedLanguageIds().join(', ')}] (runtime WASM: ${runtimeUri.fsPath})`
  );

  const inlayHintsProvider = new BigOInlayHintsProvider(engine, readConfig);
  const hoverProvider = new BigOHoverProvider(engine, readConfig);
  const selectors = languageRegistry.getDocumentSelectors();

  context.subscriptions.push(
    inlayHintsProvider,
    hoverProvider,
    vscode.languages.registerInlayHintsProvider(selectors, inlayHintsProvider),
    vscode.languages.registerHoverProvider(selectors, hoverProvider),
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (!languageRegistry.has(event.document.languageId)) {
        return;
      }
      engine.invalidateDocument(event.document.uri);
      inlayHintsProvider.scheduleRefresh(readConfig().debounceMs);
    }),
    vscode.workspace.onDidCloseTextDocument((document) => {
      engine.invalidateDocument(document.uri);
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration('bigOLens')) {
        return;
      }
      logInfo(outputChannel, 'Configuration updated; refreshing inlay hints.');
      inlayHintsProvider.scheduleRefresh(0);
    })
  );
}

export function deactivate(): void {
  activeEngine?.dispose();
  activeEngine = undefined;
}
