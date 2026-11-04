import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';
await mkdir('lib', { recursive: true });
for (const format of ['esm', 'cjs']) {
  await build({ entryPoints: ['src/index.ts', 'src/markdown.ts'], bundle: true,
    platform: 'browser', format, target: 'es2022', outdir: 'lib', outExtension: { '.js': format === 'esm' ? '.js' : '.cjs' },
    external: ['markdown-it'], sourcemap: false });
}
