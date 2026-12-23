import type { ComplexityFinding } from '../types';

const DEFAULT_MAX_ENTRIES = 50;

/**
 * Bounded LRU cache keyed by `${uri}@${version}`.
 * Ensures InlayHintsProvider and HoverProvider share one analysis per document version.
 */
export class ComplexityCache {
  private readonly entries = new Map<string, ComplexityFinding[]>();
  private readonly maxEntries: number;

  constructor(maxEntries: number = DEFAULT_MAX_ENTRIES) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  static makeKey(uri: string, version: number): string {
    return `${uri}@${version}`;
  }

  get size(): number {
    return this.entries.size;
  }

  get(uri: string, version: number): ComplexityFinding[] | undefined {
    const key = ComplexityCache.makeKey(uri, version);
    const cached = this.entries.get(key);
    if (!cached) {
      return undefined;
    }

    // Refresh recency for LRU ordering.
    this.entries.delete(key);
    this.entries.set(key, cached);

    return cached.slice();
  }

  set(uri: string, version: number, findings: readonly ComplexityFinding[]): void {
    // Drop stale versions of the same document URI.
    this.deleteByUri(uri);

    const key = ComplexityCache.makeKey(uri, version);
    this.entries.set(key, findings.slice());

    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.entries.delete(oldestKey);
    }
  }

  deleteByUri(uri: string): void {
    for (const key of Array.from(this.entries.keys())) {
      const separatorIndex = key.lastIndexOf('@');
      if (separatorIndex !== -1 && key.slice(0, separatorIndex) === uri) {
        this.entries.delete(key);
      }
    }
  }

  clear(): void {
    this.entries.clear();
  }
}
