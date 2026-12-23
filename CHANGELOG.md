# Changelog

All notable changes to **Big-O Inlay Lens** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-23

### Added
- **Zero-Setup WASM Runtime:** Bundled `web-tree-sitter` (`tree-sitter.wasm`) and `tree-sitter-python.wasm` directly in `dist/assets/` — no external Python, `pip`, or `venv` required.
- **Extensible Language Architecture:** Plugin-based `LanguageRegistry` (`src/languages/registry.ts`), shared core engine (`src/core/complexityEngine.ts`), and common types (`src/types.ts`) designed for adding future languages without modifying UI or cache layers.
- **Python Complexity Analyzer (`src/languages/python/`):**
  - `for` / `async for` and `while` loops including nesting depth, constant-length loop exceptions (e.g. `range(10)`), and logarithmic loop updates (e.g. `x //= 2`, binary search patterns).
  - List, dict, and set comprehensions plus generator expressions (distinguishing consumed vs. unconsumed generators).
  - Heuristics for `sorted()`, `.sort()`, `in` membership checks (known linear vs. hash vs. unknown containers), `sum`/`min`/`max`/`any`/`all`, `.insert(0, ...)`, `.pop(0)`, and slicing inside loops.
  - Direct recursion analysis for `def`, `async def`, and class methods (`self.<name>` / `cls.<name>`), including branching factor and divide-and-conquer / halving heuristics.
  - Defensive handling of syntax errors and incomplete code during typing (`isPartial` flag, `low` confidence, safe `MAX_AST_DEPTH`).
- **VS Code UI Integration:**
  - `BigOInlayHintsProvider` displaying compact inline Big-O hints with tooltips and configurable `minComplexity` threshold.
  - `BigOHoverProvider` showing detailed factor breakdowns with line numbers (`L<n>`), confidence levels, and partial-parse notices.
  - `OutputChannel` (`Big-O Inlay Lens`) logging with one-time warning notifications for WASM load errors and clean `dispose()` lifecycle management.
- **Caching & Performance:** Bounded LRU cache keyed by `uri@version`, shared in-flight analysis deduplication, cancellable debounce (`bigOLens.debounceMs`), file-size guard (`bigOLens.maxFileSizeKB`), and guaranteed `tree.delete()` WASM memory cleanup.
- **Configuration Settings:** `bigOLens.enabled`, `bigOLens.showInlayHints`, `bigOLens.showHoverDetails`, `bigOLens.minComplexity`, `bigOLens.maxFileSizeKB`, `bigOLens.debounceMs`, and `bigOLens.languages.enabled`.
- **Packaging & Docs:** `esbuild` bundler with automated WASM asset copy, `.vscodeignore`, `MIT` license, `Architecture.md`, and Marketplace `README.md`.
