import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const isProduction = process.argv.includes('--production');
const isWatch = process.argv.includes('--watch');

const distDir = path.join(__dirname, 'dist');
const assetsDir = path.join(distDir, 'assets');

/**
 * Declarative list of WASM assets bundled into dist/assets/.
 * To add a new language in v2+, append its grammar package entry here.
 */
const WASM_ASSETS = [
  {
    packageName: 'web-tree-sitter',
    candidates: ['tree-sitter.wasm', 'web-tree-sitter.wasm'],
    targetName: 'tree-sitter.wasm',
  },
  {
    packageName: 'tree-sitter-python',
    candidates: ['tree-sitter-python.wasm'],
    targetName: 'tree-sitter-python.wasm',
  },
];

function resolvePackageWasm(asset) {
  const pkgJsonPath = require.resolve(`${asset.packageName}/package.json`);
  const pkgDir = path.dirname(pkgJsonPath);

  for (const relativeCandidate of asset.candidates) {
    const candidatePath = path.join(pkgDir, relativeCandidate);
    if (fs.existsSync(candidatePath)) {
      return candidatePath;
    }
  }

  throw new Error(
    `Could not find any WASM file for "${asset.packageName}" (checked: ${asset.candidates.join(', ')})`
  );
}

function copyWasmAssets() {
  fs.mkdirSync(assetsDir, { recursive: true });

  for (const asset of WASM_ASSETS) {
    const sourcePath = resolvePackageWasm(asset);
    const destinationPath = path.join(assetsDir, asset.targetName);
    fs.copyFileSync(sourcePath, destinationPath);
    console.log(
      `[wasm] copied ${asset.packageName}/${path.basename(sourcePath)} -> dist/assets/${asset.targetName}`
    );
  }
}

const copyWasmPlugin = {
  name: 'copy-wasm-assets',
  setup(build) {
    build.onEnd((result) => {
      if (result.errors.length === 0) {
        copyWasmAssets();
      }
    });
  },
};

/** @type {import('esbuild').BuildOptions} */
const buildOptions = {
  entryPoints: [path.join(__dirname, 'src', 'extension.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  outfile: path.join(distDir, 'extension.js'),
  external: ['vscode'],
  sourcemap: !isProduction,
  minify: isProduction,
  logLevel: 'info',
  plugins: [copyWasmPlugin],
};

async function main() {
  if (isWatch) {
    const ctx = await esbuild.context(buildOptions);
    await ctx.watch();
    console.log('[watch] building extension and copying WASM assets...');
  } else {
    await esbuild.build(buildOptions);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
