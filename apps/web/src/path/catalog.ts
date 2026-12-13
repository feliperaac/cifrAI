import { useEffect, useState } from 'react';
import type { Lesson, Unit } from '@cifrai/content';

/** A trilha só precisa dos metadados; os exercícios vêm do `LessonLoader` ao abrir a lição. */
export type CatalogLesson = Pick<
  Lesson,
  'id' | 'title' | 'objective' | 'category' | 'status' | 'xp' | 'exerciseCount' | 'prerequisites'
>;
export type CatalogUnit = Pick<Unit, 'id' | 'title' | 'description'> & {
  lessons: CatalogLesson[];
};

/** Unidades em ordem de currículo (a ordem do array é a ordem de estudo). */
export type CurriculumLoader = () => Promise<CatalogUnit[]>;

/**
 * Fonte do currículo: o conteúdo real (`packages/content/units`) empacotado no build, um chunk por
 * unidade. Só em DEV com `VITE_DEV_FIXTURES=1` serve o catálogo de fixture (u97..u99, usado pelo E2E);
 * a condição é constante no build, então os fixtures não entram no bundle de produção.
 */
export const defaultCurriculumLoader: CurriculumLoader =
  import.meta.env.DEV && import.meta.env.VITE_DEV_FIXTURES === '1'
    ? async () => (await import('../pages/dev/fixtureCatalog')).devCatalog
    : () => import('../content/realContent').then((m) => m.realContentLoaders.curriculum());

export type CurriculumLoad =
  | { status: 'loading' }
  | { status: 'ready'; units: CatalogUnit[] }
  | { status: 'empty' }
  | { status: 'error' };

export function useCurriculum(
  load: CurriculumLoader = defaultCurriculumLoader,
  attempt = 0,
): CurriculumLoad {
  const [result, setResult] = useState<{ key: number; value: CurriculumLoad } | null>(null);

  useEffect(() => {
    let cancelled = false;
    load().then(
      (units) => {
        if (!cancelled) {
          setResult({
            key: attempt,
            value: units.length === 0 ? { status: 'empty' } : { status: 'ready', units },
          });
        }
      },
      () => {
        if (!cancelled) setResult({ key: attempt, value: { status: 'error' } });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [load, attempt]);

  return result?.key === attempt ? result.value : { status: 'loading' };
}
