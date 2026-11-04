import { build } from 'esbuild';
const options = { bundle: true, platform: 'node', target: 'node22', format: 'esm', banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" }, plugins: [{ name: 'no-native-websocket-addons', setup(build) { build.onResolve({ filter: /^(bufferutil|utf-8-validate)$/ }, args => ({ path: args.path, namespace: 'disabled-native' })); build.onLoad({ filter: /.*/, namespace: 'disabled-native' }, () => ({ contents: 'throw new Error("Optional native addon disabled");', loader: 'js' })); } }] };
await build({ ...options, entryPoints: ['src/server.ts'], outfile: 'dist/server.mjs' });
await build({ ...options, entryPoints: ['src/gateway.ts'], outfile: 'dist/gateway.mjs' });
