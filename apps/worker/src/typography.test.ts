import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Apostrophe droite exclusivement, jamais l'apostrophe typographique U+2019, dans tout le dépôt
// (ce test vit dans le worker, mais parcourt aussi le web, les paquets, la base et la doc).
const root = join(import.meta.dirname, '../../..');

function files(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path).flatMap((name) => files(join(path, name)));
}

describe('typographie', () => {
  it("n'utilise jamais l'apostrophe typographique dans le dépôt", () => {
    const offenders = [
      'apps/web/app',
      'apps/web/components',
      'apps/web/lib',
      'apps/web/proxy.ts',
      'apps/worker/src',
      'packages/core/src',
      'packages/db/src',
      'packages/providers/src',
      'packages/providers/test',
      'supabase/migrations',
      'supabase/templates',
      'supabase/tests',
      'e2e',
      'docs',
      'infra',
      '.github',
      'README.md',
    ]
      .flatMap((path) => files(join(root, path)))
      .filter((f) => !f.endsWith('typography.test.ts') && readFileSync(f, 'utf8').includes('’'))
      .map((f) => f.slice(root.length + 1));
    expect(offenders).toEqual([]);
  });
});
