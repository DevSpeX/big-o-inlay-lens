import * as vscode from 'vscode';
import type { ComplexityEngine } from '../core/complexityEngine';
import type { BigOLensConfig, ComplexityFinding } from '../types';

function toSignatureRange(finding: ComplexityFinding): vscode.Range {
  return new vscode.Range(
    finding.range.startLine,
    finding.range.startChar,
    finding.hintPosition.line,
    finding.hintPosition.character
  );
}

function findMatchingFinding(
  findings: readonly ComplexityFinding[],
  position: vscode.Position
): { finding: ComplexityFinding; signatureRange: vscode.Range } | undefined {
  let best: { finding: ComplexityFinding; signatureRange: vscode.Range; span: number } | undefined;

  for (const finding of findings) {
    const signatureRange = toSignatureRange(finding);
    if (!signatureRange.contains(position)) {
      continue;
    }

    const lineSpan = signatureRange.end.line - signatureRange.start.line;
    const charSpan =
      lineSpan === 0
        ? signatureRange.end.character - signatureRange.start.character
        : lineSpan * 10000 + signatureRange.end.character;

    if (!best || charSpan < best.span) {
      best = { finding, signatureRange, span: charSpan };
    }
  }

  return best ? { finding: best.finding, signatureRange: best.signatureRange } : undefined;
}

function formatHoverMarkdown(finding: ComplexityFinding): vscode.MarkdownString {
  const prefix = finding.isAsync ? 'async def' : 'def';
  const kind = finding.isMethod ? 'Method' : 'Function';
  const markdown = new vscode.MarkdownString();
  markdown.isTrusted = false;

  markdown.appendMarkdown(`### Big-O Inlay Lens — \`${finding.bigO}\`\n\n`);
  markdown.appendMarkdown(
    `${kind}: \`${prefix} ${finding.functionName}\` · Confidence: **${finding.confidence}**\n\n`
  );

  if (finding.isPartial) {
    markdown.appendMarkdown(
      '> **Partial estimate:** Syntax errors or incomplete code were detected inside this function.\n\n'
    );
  }

  if (finding.reasons.length > 0) {
    markdown.appendMarkdown('**Detected factors:**\n');
    for (const reason of finding.reasons) {
      markdown.appendMarkdown(
        `- **L${reason.line + 1}** (\`${reason.contribution}\`): ${reason.message}\n`
      );
    }
    markdown.appendMarkdown('\n');
  } else {
    markdown.appendMarkdown(
      'No loops, recursive calls, or super-linear operations detected.\n\n'
    );
  }

  markdown.appendMarkdown(
    '_Heuristic static estimate based on local Tree-sitter AST analysis._'
  );

  return markdown;
}

/**
 * Provides detailed Big-O complexity explanations when hovering over function signatures.
 * Shares the exact same `uri@version` cache and in-flight promises as InlayHintsProvider.
 */
export class BigOHoverProvider implements vscode.HoverProvider, vscode.Disposable {
  private disposed = false;

  constructor(
    private readonly engine: ComplexityEngine,
    private readonly getConfig: () => BigOLensConfig
  ) {}

  async provideHover(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken
  ): Promise<vscode.Hover | undefined> {
    if (this.disposed || token.isCancellationRequested) {
      return undefined;
    }

    const config = this.getConfig();
    if (
      !config.enabled ||
      !config.showHoverDetails ||
      !config.enabledLanguages.includes(document.languageId)
    ) {
      return undefined;
    }

    const findings = await this.engine.analyzeDocument(document, token, {
      maxFileSizeKB: config.maxFileSizeKB,
    });
    if (this.disposed || token.isCancellationRequested) {
      return undefined;
    }

    const match = findMatchingFinding(findings, position);
    if (!match) {
      return undefined;
    }

    return new vscode.Hover(formatHoverMarkdown(match.finding), match.signatureRange);
  }

  dispose(): void {
    this.disposed = true;
  }
}
