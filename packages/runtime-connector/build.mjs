import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';

await mkdir('lib', { recursive: true });
await copyFile('src/library.d.ts', 'lib/library.d.ts');
const shared = {
  bundle: true, platform: 'node', target: 'node22', format: 'esm', sourcemap: false,
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  external: ['bufferutil', 'utf-8-validate'],
  alias: {
    '@dsh-companion/provider-client/runtime': './src/provider-remotes.ts',
    '@dsh-companion/web-search/protocol': '../../packages/web-search/src/protocol.ts',
    '@dsh-companion/image-generation/protocol': '../../packages/image-generation/src/protocol.ts',
    '@dsh-companion/remote-access/protocol': '../../packages/remote-access/src/protocol.ts',
  },
};
await build({ ...shared, entryPoints: ['src/main.ts'], outfile: 'lib/connector.mjs' });
await build({ ...shared, entryPoints: ['src/adapter.ts'], outfile: 'lib/adapter.mjs' });
await build({ ...shared, entryPoints: ['src/library.ts'], outfile: 'lib/library.mjs' });
await build({ ...shared, entryPoints: ['tests/adapter.test.ts'], outfile: 'lib/adapter.test.mjs' });
