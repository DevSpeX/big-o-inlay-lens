# Big-O Inlay Lens — Architektur

## 1. Zielbild & Architekturprinzipien

**Big-O Inlay Lens** ist eine vollständig lokal laufende, distributierbare VS Code Extension (`.vsix` / Marketplace) zur heuristischen Anzeige von Zeitkomplexitäten (Big-O) direkt an Funktionssignaturen.

- **Zero-Setup-Laufzeit:** `web-tree-sitter` und `tree-sitter-python.wasm` sind fest im Extension-Bundle enthalten. Kein externes Python, `pip`, `venv` oder Netzwerkzugriff erforderlich.
- **Saubere Schichttrennung:** Strikt getrennt in **UI-Layer** (`src/ui/`), **Core-Layer** (`src/core/`) und **Language-Layer** (`src/languages/`).
- **Spracherweiterbarkeit:** Fokus in v1 auf Python. Neue Sprachen werden über eine Registry registriert, ohne UI- oder Cache-Code anzupassen.
- **Ressourcenschonend & fehlertolerant:** Caching pro `uri + version`, Lazy-Loading von WASM-Grammatiken und Graceful Fallback bei Syntax- oder Ladefehlern.

---

## 2. Systemübersicht & Datenfluss

```text
VS Code Editor (Inlay Hints / Hover)
            │
            ▼
     src/extension.ts
      ├── src/ui/inlayHintsProvider.ts ──┐
      └── src/ui/hoverProvider.ts      ──┤
                                         ▼
                           src/core/complexityEngine.ts
                            ├──► src/core/cache.ts        (Key: uri::version, LRU)
                            ├──► src/languages/registry.ts
                            │      └──► src/languages/python/  (v2+: ts, go, ...)
                            └──► web-tree-sitter (WASM)
                                   ├── dist/assets/tree-sitter.wasm
                                   └── dist/assets/tree-sitter-python.wasm
```

**Ablauf einer Anfrage:**
1. VS Code ruft den `InlayHintsProvider` (für den sichtbaren Bereich) oder `HoverProvider` auf.
2. Beide fragen `complexityEngine.analyzeDocument(document, token)` an.
3. Bei einem Cache-Treffer für `${uri}::${version}` werden die gespeicherten Ergebnisse sofort zurückgegeben (kein doppeltes Parsen).
4. Bei einem Cache-Miss lädt die Engine lazy den passenden `LanguageAnalyzer` aus der Registry und die zugehörige `.wasm`-Grammatik, parst das Dokument mit `web-tree-sitter`, führt die AST-Analyse aus und speichert das Ergebnis im Cache.
5. Beim Schließen eines Dokuments (`onDidCloseTextDocument`) werden dessen Cache-Einträge entfernt.

---

## 3. Projekt- & Modulstruktur

```text
bigonotationvsix/
├── package.json                      # Manifest, activationEvents, Einstellungen, Scripts
├── tsconfig.json
├── esbuild.mjs                       # Bundling + Kopieren der WASM-Assets nach dist/assets/
├── .vscodeignore                     # Schlankes VSIX (nur dist/ + Manifest/README)
├── Architecture.md
├── dist/                             # Build-Artefakt (ins VSIX gepackt)
│   ├── extension.js
│   └── assets/
│       ├── tree-sitter.wasm
│       └── tree-sitter-python.wasm
└── src/
    ├── extension.ts                  # Einstiegspunkt, Aktivierung, Dispose
    ├── types.ts                      # Gemeinsame Datenmodelle & Interfaces
    ├── core/
    │   ├── cache.ts                  # URI+Version-Cache (LRU, Invalidation)
    │   └── complexityEngine.ts       # WASM-Lifecycle, Language-Loader, Orchestrierung
    ├── languages/
    │   ├── registry.ts               # Zentrale Language-Registry
    │   └── python/
    │       ├── index.ts              # LanguageAnalyzer-Definition für Python
    │       └── analyzer.ts           # AST-Heuristiken für Python-Funktionen
    └── ui/
        ├── inlayHintsProvider.ts     # Kompakte Big-O-Inlay-Hints
        └── hoverProvider.ts          # Detail-Erklärung beim Hover
```

---

## 4. Komponenten & Schnittstellen

### `src/types.ts`
Definiert die sprachunabhängigen Verträge zwischen Core, UI und Sprachmodulen:

```ts
export type BigO =
  | 'O(1)'
  | 'O(log n)'
  | 'O(n)'
  | 'O(n log n)'
  | 'O(n²)'
  | 'O(n³)'
  | 'O(2^n)'
  | 'O(n^k)';

export interface ComplexityReason {
  line: number;          // 0-basierte Dokumentzeile
  message: string;       // z. B. "Verschachtelte for-Schleife (Tiefe 2)"
  contribution: BigO;
}

export interface ComplexityResult {
  functionName: string;
  range: {
    startLine: number;
    startChar: number;
    endLine: number;
    endChar: number;
  };
  hintPosition: { line: number; character: number };
  bigO: BigO;
  reasons: ComplexityReason[];
  confidence: 'high' | 'medium' | 'low';
  isPartial?: boolean;   // true, wenn im Funktions-Subtree Parse-Fehler lagen
}

export interface LanguageAnalyzer {
  readonly languageId: string;
  readonly wasmFile: string;          // Dateiname in dist/assets/, z. B. "tree-sitter-python.wasm"
  analyze(tree: SyntaxTree, source: string): ComplexityResult[];
}
```

### `src/core/cache.ts`
- In-Memory-Cache (begrenzte Kapazität, z. B. LRU mit 50 Einträgen).
- Schlüsselformat: `${document.uri.toString()}::${document.version}`.
- Methode `deleteByUri(uri: string)` zum Entfernen veralteter Versionen bei Dokumentänderungen und beim Schließen (`onDidCloseTextDocument`).
- Wird gemeinsam von Inlay- und Hover-Provider genutzt.

### `src/core/complexityEngine.ts`
- Initialisiert `web-tree-sitter` einmalig als Lazy-Singleton via `Parser.init({ locateFile })`, wobei `locateFile` auf das gebündelte `dist/assets/tree-sitter.wasm` verweist.
- Lädt und cached `Parser.Language`-Instanzen lazy pro `languageId` über den `wasmFile`-Eintrag aus der Registry.
- Stellt `analyzeDocument(document, token?)` bereit:
  - Prüft Dateigrößen-Guard (z. B. Skip ab 200 KB) und `token?.isCancellationRequested`.
  - Liefert Cache-Treffer direkt aus `cache.ts`.
  - Löst den passenden `LanguageAnalyzer` über `registry.get(document.languageId)` auf.
  - Parst den Quelltext, gibt `tree.delete()` im `finally`-Block sicher frei (WASM-Speicherhygiene) und speichert das Ergebnis.

### `src/languages/registry.ts`
- Einfache Map-basierte Registry mit `register(analyzer)`, `get(languageId)` und `getSupportedLanguageIds()`.
- Registriert in v1 den Python-Analyzer.
- Entkoppelt `core/` und `ui/` vollständig von sprachspezifischer Logik.

### `src/languages/python/`
- `index.ts`: Exportiert `pythonAnalyzer: LanguageAnalyzer` (`languageId: 'python'`, `wasmFile: 'tree-sitter-python.wasm'`).
- `analyzer.ts`: Traversiert `function_definition`-Knoten (inkl. Methoden) und bewertet heuristisch:
  - **Schleifen & Comprehensions:** Verschachtelungstiefe von `for`, `while`, List/Dict/Set-Comprehensions und Generator-Expressions.
  - **Bekannte Builtins & Methoden:** `sorted(...)`, `.sort()` → `O(n log n)`; lineare Operationen (`in` auf Listen, `sum`/`min`/`max`, Slicing) als Hinweise.
  - **Rekursion:** Erkennt Selbstaufrufe innerhalb der Funktion (einfach vs. verzweigt → `O(2^n)`, Halbierung/Teilung → `O(log n)` als Best-Effort-Heuristik).
  - **Ausgabe:** Kompaktes `bigO`, exakte `hintPosition` am Ende der Funktionssignatur sowie strukturierte `reasons` für den Hover.

### `src/ui/inlayHintsProvider.ts`
- Implementiert `vscode.InlayHintsProvider`.
- Ruft `complexityEngine.analyzeDocument(document, token)` auf und filtert Ergebnisse auf den angeforderten `range`.
- Rendert kompakte Inlay Hints (z. B. ` O(n²)`) mit dezenter Darstellung, optionalem Tooltip und Prüfung von `CancellationToken` sowie Extension-Einstellungen (z. B. `bigOInlayLens.enabled`).

### `src/ui/hoverProvider.ts`
- Implementiert `vscode.HoverProvider`.
- Greift auf denselben `uri + version`-Cache über `complexityEngine` zu.
- Zeigt beim Hover über Funktionsnamen/Signaturen eine Markdown-Übersicht: geschätztes Big-O, Liste der `reasons` (mit Zeilenbezug), Konfidenz sowie kurzen Heuristik-Hinweis.

### `src/extension.ts`
- Aktivierung über `onLanguage:python` (bzw. je unterstützter Sprache).
- Bestimmt den Asset-Basisordner über `context.asAbsolutePath('dist/assets')`.
- Erstellt `OutputChannel`, `ComplexityCache`, `ComplexityEngine` und registriert `InlayHintsProvider` sowie `HoverProvider` für alle IDs aus `registry.getSupportedLanguageIds()`.
- Verknüpft `onDidCloseTextDocument` mit `cache.deleteByUri(...)` und gibt Ressourcen in `deactivate()` frei.

---

## 5. Zero-Setup-Laufzeit & `vsce`-Packaging

- **Bundling (`esbuild.mjs`):**
  - Bündelt `src/extension.ts` → `dist/extension.js` (`format: 'cjs'`, `platform: 'node'`, `external: ['vscode']`).
  - Kopiert im selben Build-Schritt `node_modules/web-tree-sitter/tree-sitter.wasm` und die Python-Grammatik (`tree-sitter-python.wasm`) nach `dist/assets/`.
- **Stabile Asset-Pfade:**
  - Im Code ausschließlich `context.asAbsolutePath(path.join('dist', 'assets', fileName))` (bzw. `vscode.Uri.joinPath(context.extensionUri, 'dist', 'assets', fileName)`).
  - Keine Laufzeit-Abhängigkeit zu `node_modules/`, System-Python oder globalen Tools.
- **`.vscodeignore`:**
  - Schließt `src/**`, `node_modules/**`, `tsconfig.json`, `esbuild.mjs` und Tests aus.
  - Behält explizit `dist/extension.js`, `dist/assets/*.wasm`, `package.json` und `README.md`.
- **Paketierung:**
  - `vsce package --no-dependencies` erzeugt ein selbstständiges `.vsix`, das auf Windows, macOS und Linux ohne Nachinstallation läuft.

---

## 6. Fehlertoleranz (Graceful Fallback) & Performance

- **Partielle Syntaxbäume beim Tippen:** Tree-sitter markiert fehlerhafte Stellen mit `ERROR`/`MISSING`-Knoten. Betroffene Funktionen werden entweder übersprungen oder mit `isPartial: true` (z. B. Konfidenz `low`) behandelt; fehlerfreie Funktionen in derselben Datei bleiben annotiert.
- **WASM-/Runtime-Fehler:** Fehler beim Initialisieren von `web-tree-sitter`, Laden einer `.wasm`-Datei oder Analysieren werden genau einmal in den `OutputChannel` protokolliert. Die Provider geben `[]` bzw. `undefined` zurück — keine störenden Error-Popups.
- **Performance-Leitplanken:**
  - Kein Re-Parse ohne Versionsänderung (`uri + version`-Cache).
  - Dateigrößen-Limit (z. B. 200 KB, konfigurierbar).
  - Konsequentes `tree.delete()` zur Vermeidung von WASM-Heap-Leaks.
  - `CancellationToken`-Prüfungen vor und nach teuren Schritten.

---

## 7. Erweiterbarkeit für weitere Sprachen (v2+)

Eine neue Sprache (z. B. TypeScript, JavaScript, Go, Rust) erfordert **keine** Änderungen an `src/core/` oder `src/ui/`:

1. Passende `tree-sitter-<lang>.wasm` in den Asset-Copy-Schritt von `esbuild.mjs` aufnehmen.
2. `src/languages/<lang>/` mit einer `LanguageAnalyzer`-Implementierung anlegen und in `src/languages/registry.ts` registrieren.
3. In `package.json` das passende `activationEvents`-Eintrag (`onLanguage:<lang>`) ergänzen.
