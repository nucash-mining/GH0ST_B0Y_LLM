// Lets node run the site's TypeScript: imports there have no file extension.
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
registerHooks({ resolve(spec, ctx, next) {
  if (/^\.\.?\//.test(spec) && ctx.parentURL && !/\.\w+$/.test(spec)) {
    const u = new URL(`${spec}.ts`, ctx.parentURL);
    if (existsSync(fileURLToPath(u))) return next(u.href, ctx);
  }
  return next(spec, ctx);
} });
