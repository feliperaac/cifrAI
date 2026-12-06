import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { devCatalog } from './fixtureCatalog';

const DEV_UNITS_DIR = join(__dirname, '../../../../../packages/content/dev-units');

/** O servidor de dev só aceita lições que conhece: `dev-units/` precisa espelhar o catálogo de fixture. */
describe('dev-units espelha fixtureCatalog', () => {
  it('mesmas unidades, lições, XP e status', () => {
    const files = readdirSync(DEV_UNITS_DIR).filter((f) => f.endsWith('.json'));
    const units = files.map(
      (f) =>
        JSON.parse(readFileSync(join(DEV_UNITS_DIR, f), 'utf8')) as {
          id: string;
          lessons: { id: string; xp: number; status: string }[];
        },
    );
    const shape = (list: typeof units) =>
      list
        .map((u) => ({
          id: u.id,
          lessons: u.lessons.map(({ id, xp, status }) => ({ id, xp, status })),
        }))
        .sort((a, b) => a.id.localeCompare(b.id));
    expect(shape(units)).toEqual(shape(devCatalog));
  });
});
