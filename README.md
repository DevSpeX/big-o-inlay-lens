# Big-O Inlay Lens

Local, zero-setup heuristic **Big-O time complexity** inlay hints and hover explanations directly next to your function signatures — powered by bundled `web-tree-sitter` WASM.

No external Python installation, `pip`, `venv`, or network access required.

<!-- TODO: Add a screenshot or GIF at images/demo.gif (and allow !images/** in .vscodeignore) and uncomment the line below. -->
<!-- ![Big-O Inlay Lens Demo](images/demo.gif) -->

---

## Features

- **Zero-Setup Runtime:** Bundles `web-tree-sitter` (`tree-sitter.wasm`) and `tree-sitter-python.wasm` directly in the extension package.
- **Inline Big-O Hints:** Displays compact time complexity estimates (e.g. `O(1)`, `O(log n)`, `O(n)`, `O(n log n)`, `O(n²)`, `O(n³)`, `O(n^k)`, `O(2^n)`) at the end of function signatures.
- **Hover Explanations:** Hover over any function signature to inspect detected factors with line numbers (`L<n>`), confidence level (`high`, `medium`, `low`), and partial-parse notices.
- **Python Support (v1):**
  - `for` / `async for` and `while` loops including nesting depth, constant-length loop exceptions (e.g. `range(10)`), and logarithmic loop updates (e.g. `x //= 2`, binary search patterns).
  - List, dict, and set comprehensions plus generator expressions (distinguishing consumed vs. unconsumed generators).
  - Built-in & container heuristics (`sorted()`, `.sort()`, `in` checks on known `list`/`tuple`/`str` vs. `set`/`dict` vs. unknown containers, `sum`/`min`/`max`/`any`/`all`, `.insert(0, ...)`, `.pop(0)`, slicing inside loops).
  - Direct recursion detection for `def`, `async def`, and methods (`self.<name>` / `cls.<name>`), including branching factor and divide-and-conquer / halving heuristics.
  - Resilient handling of syntax errors and incomplete code while typing — broken functions are flagged as partial (`(?)`, `low` confidence) without crashing or hiding valid functions in the same file.
- **Fast & Extensible:** Uses `uri@version` LRU caching, debounced re-analysis, file-size guards, and a clean language-registry architecture ready for additional languages in future releases.

---

## Installation

### From the VS Code Marketplace
Search for **Big-O Inlay Lens** in the Extensions view (`Ctrl+Shift+X` / `Cmd+Shift+X`), or run:

```bash
code --install-extension FlorianWiedenbein.big-o-inlay-lens
```

### From a local `.vsix` file
```bash
code --install-extension big-o-inlay-lens-0.1.0.vsix
```

---

## Configuration

All settings live under the `bigOLens.*` namespace in VS Code Settings:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `bigOLens.enabled` | `boolean` | `true` | Enable or disable Big-O Inlay Lens analysis. |
| `bigOLens.showInlayHints` | `boolean` | `true` | Show inline Big-O complexity hints next to function signatures. |
| `bigOLens.showHoverDetails` | `boolean` | `true` | Show detailed Big-O reasoning when hovering over a function signature. |
| `bigOLens.minComplexity` | `string` | `"O(1)"` | Minimum estimated complexity required before displaying an inlay hint (`O(1)`, `O(log n)`, `O(n)`, `O(n log n)`, `O(n²)`, `O(n³)`, `O(2^n)`). |
| `bigOLens.maxFileSizeKB` | `number` | `200` | Skip analysis for files larger than this size in KB (`10`–`2048`). |
| `bigOLens.debounceMs` | `number` | `180` | Debounce delay in milliseconds before re-analyzing edited files (`0`–`2000`). |
| `bigOLens.languages.enabled` | `string[]` | `["python"]` | Language IDs for which Big-O Inlay Lens is enabled. |

---

## Requirements & Privacy

- **VS Code:** `^1.85.0`
- **Privacy:** 100% local static AST analysis. Your code never leaves your machine, is never executed, and no telemetry is collected.

---

## Known Limitations & Troubleshooting

- **Heuristic Analysis:** Results are static best-effort estimates based on Tree-sitter AST patterns. Indirect recursion, cross-function call graphs, and untyped dynamic containers cannot be proven statically; check the hover confidence level and factor list for context.
- **Hints Not Showing?**
  - Verify that VS Code's built-in setting `editor.inlayHints.enabled` is not set to `"off"`.
  - Confirm `bigOLens.enabled` and `bigOLens.showInlayHints` are `true`, and that `bigOLens.minComplexity` is not filtering out your functions.
  - Check **View → Output** and select **Big-O Inlay Lens** for diagnostics or WASM load errors.

---

## Development

```bash
npm install
npm run typecheck   # TypeScript check
npm run compile     # Dev bundle + copy WASM assets to dist/assets/
npm run watch       # Rebuild on file changes
npm run package     # Build production bundle and generate .vsix
```

---

## Links & Feedback

- **Repository:** https://github.com/DevSpeX/big-o-inlay-lens
- **Issues & Feature Requests:** https://github.com/DevSpeX/big-o-inlay-lens/issues
- **Changelog:** [CHANGELOG.md](https://github.com/DevSpeX/big-o-inlay-lens/blob/main/CHANGELOG.md)
- **Contact / Website:** [florianwiedenbein.de](https://www.florianwiedenbein.de)

---

## License

Licensed under the [MIT License](LICENSE).

Created by **Florian Wiedenbein**.
