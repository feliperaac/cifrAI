import type { Unit } from '@cifrai/content';
import type { CatalogUnit, CurriculumLoader } from '../path/catalog';
import type { LessonLoader } from '../lesson/useLesson';

/** Um import dinâmico por unidade (`unitId.json`): cada unidade vira um chunk cacheado pelo service worker. */
export type UnitModules = Record<string, () => Promise<Unit>>;

const UNIT_FILE = /([^/]+)\.json$/;

/** Ordem de estudo = ordem do ID da unidade (`u00` < `u01` ...), a mesma do arquivo `units/uNN.json`. */
function orderedEntries(modules: UnitModules): [string, () => Promise<Unit>][] {
  return Object.entries(modules)
    .map(([path, load]): [string, () => Promise<Unit>] => [UNIT_FILE.exec(path)?.[1] ?? path, load])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

export function toCatalogUnit(unit: Unit): CatalogUnit {
  return {
    id: unit.id,
    title: unit.title,
    description: unit.description,
    lessons: unit.lessons.map(
      ({ id, title, objective, category, status, xp, exerciseCount, prerequisites }) => ({
        id,
        title,
        objective,
        category,
        status,
        xp,
        exerciseCount,
        prerequisites,
      }),
    ),
  };
}

/**
 * Carregadores sobre o bundle estático do conteúdo (offline-first: os JSON viram chunks do build,
 * pré-cacheados pelo service worker). O conteúdo é validado com o schema do `@cifrai/content` no
 * teste (`realContent.test.ts`) e em `pnpm content:validate`; o bundle não carrega o Zod.
 */
export function createContentLoaders(modules: UnitModules): {
  curriculum: CurriculumLoader;
  lesson: LessonLoader;
} {
  const entries = orderedEntries(modules);
  return {
    curriculum: async () => {
      const units = await Promise.all(entries.map(([, load]) => load()));
      return units.map(toCatalogUnit);
    },
    lesson: async (lessonId) => {
      const unitId = lessonId.split('.')[0];
      const entry = entries.find(([id]) => id === unitId);
      if (entry === undefined) return null;
      const unit = await entry[1]();
      return unit.lessons.find((l) => l.id === lessonId) ?? null;
    },
  };
}

export const realContentLoaders = createContentLoaders(
  import.meta.glob<Unit>('../../../../packages/content/units/*.json', { import: 'default' }),
);
