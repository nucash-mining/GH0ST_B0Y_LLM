#!/usr/bin/env node
/**
 * Static frontend build for GitHub Pages.
 *
 *   NEXT_PUBLIC_API_BASE=https://llm-api.example.com node scripts/build-pages.mjs
 *
 * Next's static export refuses server route handlers, so the API tree and the
 * CORS proxy are moved out of src/ for the build and always restored after.
 * Output: ./out (+ .nojekyll, + CNAME when PAGES_CNAME is set).
 */
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const stash = join(root, '.pages-build-stash');
const moves = [
  [join(root, 'src/app/api'), join(stash, 'api')],
  [join(root, 'src/proxy.ts'), join(stash, 'proxy.ts')],
];

if (!process.env.NEXT_PUBLIC_API_BASE) {
  console.error('NEXT_PUBLIC_API_BASE is required (the VPS API origin, e.g. https://llm-api.wattxchange.app)');
  process.exit(1);
}
if (existsSync(stash)) {
  console.error(`${stash} exists — a previous build was interrupted. Move its contents back into src/ first.`);
  process.exit(1);
}

mkdirSync(stash);
const moved = [];
try {
  for (const [from, to] of moves) {
    if (existsSync(from)) {
      renameSync(from, to);
      moved.push([from, to]);
    }
  }
  rmSync(join(root, '.next'), { recursive: true, force: true });
  execSync('npx next build', {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, STATIC_EXPORT: '1' },
  });
  const out = join(root, 'out');
  writeFileSync(join(out, '.nojekyll'), '');
  if (process.env.PAGES_CNAME) writeFileSync(join(out, 'CNAME'), process.env.PAGES_CNAME.trim() + '\n');
  console.log(`\nStatic site ready in ${out}  (API → ${process.env.NEXT_PUBLIC_API_BASE})`);
} finally {
  for (const [from, to] of moved.reverse()) renameSync(to, from);
  rmSync(stash, { recursive: true, force: true });
}
