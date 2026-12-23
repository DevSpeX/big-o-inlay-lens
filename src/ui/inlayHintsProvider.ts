import * as vscode from 'vscode';
import type { ComplexityEngine } from '../core/complexityEngine';
import { BIG_O_ORDER, type BigOLensConfig, type ComplexityFinding } from '../types';

const MAX_TOOLTIP_REASONS = 4;

function buildTooltip(finding: ComplexityFinding): vscode.MarkdownString {
  const signaturePrefix = finding.isAsync ? 'async def' : 'def';
  const markdown = new vscode.MarkdownString();
  markdown.isTrusted = false;

  markdown.appendMarkdown(
    `**${signaturePrefix} \`${finding.functionName}\`** — \`${finding.bigO}\` `
  );
  markdown.appendMarkdown(`_(confidence: ${finding.confidence})_\n\n`);

  if (finding.isPartial) {
    markdown.appendMarkdown(
      '> Partial estimate due to syntax errors inside this function.\n\n'
    );
  }

  const reasons = finding.reasons.slice(0, MAX_TOOLTIP_REASONS);
  for (const reason of reasons) {
    markdown.appendMarkdown(
      `- **L${reason.line + 1}** (\`${reason.contribution}\`): ${reason.message}\n`
    );
  }

  if (finding.reasons.length > MAX_TOOLTIP_REASONS) {
    const remaining = finding.reasons.length - MAX_TOOLTIP_REASONS;
    markdown.appendMarkdown(`- _+${remaining} more in hover details_\n`);
  }

  return markdown;
}

/**
 * Provides compact inline Big-O complexity hints at function signatures.
 * Uses debouncing for uncached document versions and cancels pending work cleanly.
 */
export class BigOInlayHintsProvider
  implements vscode.InlayHintsProvider, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeInlayHints = this.changeEmitter.event;

  private readonly activeTimers = new Set<ReturnType<typeof setTimeout>>();
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(
    private readonly engine: ComplexityEngine,
    private readonly getConfig: () => BigOLensConfig
  ) {}

  scheduleRefresh(delayMs: number): void {
    if (this.disposed) {
      return;
    }

    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.activeTimers.delete(this.refreshTimer);
      this.refreshTimer = undefined;
    }

    if (delayMs <= 0) {
      this.changeEmitter.fire();
      return;
    }

    const timer = setTimeout(() => {
      this.activeTimers.delete(timer);
      this.refreshTimer = undefined;
      if (!this.disposed) {
        this.changeEmitter.fire();
      }
    }, delayMs);

    this.refreshTimer = timer;
    this.activeTimers.add(timer);
  }

  async provideInlayHints(
    document: vscode.TextDocument,
    range: vscode.Range,
    token: vscode.CancellationToken
  ): Promise<vscode.InlayHint[]> {
    if (this.disposed || token.isCancellationRequested) {
      return [];
    }

    const config = this.getConfig();
    if (
      !config.enabled ||
      !config.showInlayHints ||
      !config.enabledLanguages.includes(document.languageId)
    ) {
      return [];
    }

    // Serve cached `uri@version` results immediately without waiting for debounce.
    let findings = this.engine.getCachedFindings(document);
    if (!findings) {
      const proceeded = await this.waitDebounce(config.debounceMs, token);
      if (!proceeded || this.disposed || token.isCancellationRequested) {
        return [];
      }

      findings = await this.engine.analyzeDocument(document, token, {
        maxFileSizeKB: config.maxFileSizeKB,
      });
    }

    if (this.disposed || token.isCancellationRequested) {
      return [];
    }

    const minOrder = BIG_O_ORDER[config.minComplexity];
    const hints: vscode.InlayHint[] = [];

    for (const finding of findings) {
      if (BIG_O_ORDER[finding.bigO] < minOrder) {
        continue;
      }

      const hintLine = finding.hintPosition.line;
      if (hintLine < range.start.line || hintLine > range.end.line) {
        continue;
      }

      const position = new vscode.Position(
        hintLine,
        finding.hintPosition.character
      );
      const label = finding.isPartial ? ` ${finding.bigO} (?)` : ` ${finding.bigO}`;
      const hint = new vscode.InlayHint(position, label, vscode.InlayHintKind.Type);
      hint.paddingLeft = true;
      hint.tooltip = buildTooltip(finding);
      hints.push(hint);
    }

    return hints;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }

    for (const timer of this.activeTimers) {
      clearTimeout(timer);
    }
    this.activeTimers.clear();
    this.changeEmitter.dispose();
  }

  private waitDebounce(
    delayMs: number,
    token: vscode.CancellationToken
  ): Promise<boolean> {
    if (delayMs <= 0) {
      return Promise.resolve(!token.isCancellationRequested && !this.disposed);
    }
    if (token.isCancellationRequested || this.disposed) {
      return Promise.resolve(false);
    }

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (result: boolean): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.activeTimers.delete(timer);
        cancellationDisposable.dispose();
        resolve(result);
      };

      const timer = setTimeout(() => finish(!this.disposed && !token.isCancellationRequested), delayMs);
      this.activeTimers.add(timer);

      const cancellationDisposable = token.onCancellationRequested(() => {
        finish(false);
      });
    });
  }
}
