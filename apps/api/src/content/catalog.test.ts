import { resolve } from 'node:path';
import type { Unit } from '@cifrai/content';
import { describe, expect, it } from 'vitest';
import { TEST_UNITS } from '../test-support/test-catalog.js';
import { buildCatalog, ContentLoadError, loadContentCatalog } from './catalog.js';

const edit = (fn: (lesson: Record<string, unknown>) => void): Unit[] => {
  const units = structuredClone(TEST_UNITS) as unknown as { lessons: Record<string, unknown>[] }[];
  fn(units[0]!.lessons[0]!);
  return units as unknown as Unit[];
};

describe('ETag do curriculo (F1-22)', () => {
  const base = buildCatalog(TEST_UNITS, 'c01');

  it('e um hash forte do curriculo serializado e estavel para a mesma entrada', () => {
    expect(base.etag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(buildCatalog(structuredClone(TEST_UNITS), 'c01').etag).toBe(base.etag);
  });

  it.each([
    ['titulo', (l: Record<string, unknown>) => (l.title = 'Outro titulo')],
    ['objetivo', (l: Record<string, unknown>) => (l.objective = 'Outro objetivo')],
    ['pre-requisitos', (l: Record<string, unknown>) => (l.prerequisites = ['u01.l02'])],
    ['categoria', (l: Record<string, unknown>) => (l.category = 'technique')],
  ])('mudar %s muda o ETag mas NAO a versao das regras', (_name, change) => {
    const changed = buildCatalog(edit(change), 'c01');
    expect(changed.etag).not.toBe(base.etag);
    expect(changed.version).toBe(base.version);
  });

  it('mudar XP ou numero de exercicios muda o ETag e a versao das regras', () => {
    const changed = buildCatalog(
      edit((l) => (l.xp = 99)),
      'c01',
    );
    expect(changed.etag).not.toBe(base.etag);
    expect(changed.version).not.toBe(base.version);
  });

  it('mudar o curso muda o ETag', () => {
    expect(buildCatalog(TEST_UNITS, 'c02').etag).not.toBe(base.etag);
  });
});

describe('conteudo real e diretorios extras (F2-00)', () => {
  const realDir = resolve(process.cwd(), '../../packages/content/units');
  const devDir = resolve(process.cwd(), '../../packages/content/dev-units');

  it('aceita as licoes reais da u00 e rejeita refs desconhecidas', () => {
    const catalog = loadContentCatalog(realDir);
    expect(catalog.lessonById('u00.l01')?.exerciseCount).toBe(8);
    expect(catalog.lessonById('u99.l01')).toBeUndefined();
    expect(catalog.lessonById('u00.l99')).toBeUndefined();
  });

  it('com dev-units como extra, conhece u00 e u97..u99; sem extra, nao conhece as de fixture', () => {
    const merged = loadContentCatalog(realDir, [devDir]);
    expect(merged.lessonById('u00.l01')).toBeDefined();
    expect(merged.lessonById('u99.l01')).toBeDefined();
    expect(merged.curriculum.units.map((u) => u.id)).toEqual(['u00', 'u97', 'u98', 'u99']);
  });

  it('diretorio extra inexistente ou unidade repetida derruba a carga', () => {
    expect(() => loadContentCatalog(realDir, ['/nao/existe'])).toThrow(ContentLoadError);
    expect(() => loadContentCatalog(realDir, [realDir])).toThrow(/repetida/);
  });
});
