#!/usr/bin/env node
/** Builds browser-only UI assets for the VS Code shell; never stages them into the DSH runtime. */
import { build } from '../vscode/node_modules/esbuild/lib/main.js';
import { readFile, writeFile } from 'node:fs/promises';
import { buildMath } from '../ui/chat/build-math.mjs';
const root = new URL('../', import.meta.url);
await buildMath(new URL('vscode/media/math.js', root), 'iife');
// Explicit queue exports keep lazy transcript-state wrappers available regardless of script order.
await build({ stdin: { contents: "export * from './index'; export * from './queue';", resolveDir: new URL('ui/chat/src/', root).pathname, loader: 'ts' },
  outfile: new URL('vscode/media/chat-ui.js', root).pathname, bundle: true, format: 'iife',
  globalName: 'dshCompanionChatUi', platform: 'browser', target: 'es2022', minify: true });
const css = await Promise.all(['content.css', 'theme-vscode.css'].map(name => readFile(new URL(`ui/chat/src/${name}`, root), 'utf8')));
await writeFile(new URL('vscode/media/chat-ui.css', root), css.join('\n'));
