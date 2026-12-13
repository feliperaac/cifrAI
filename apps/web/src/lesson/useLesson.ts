import { useEffect, useState } from 'react';
import type { Lesson } from '@cifrai/content';

export type LessonLoad =
  | { status: 'loading' }
  | { status: 'ready'; lesson: Lesson }
  | { status: 'empty' }
  | { status: 'error' };

export type LessonLoader = (lessonId: string) => Promise<Lesson | null>;

/**
 * Fonte de lições: conteúdo real empacotado (um chunk por unidade). Só em DEV com `VITE_DEV_FIXTURES=1`
 * serve a lição de fixture; a condição é constante no build, então o fixture sai do bundle de produção.
 */
export const defaultLessonLoader: LessonLoader =
  import.meta.env.DEV && import.meta.env.VITE_DEV_FIXTURES === '1'
    ? async (lessonId) => {
        const [{ devLesson }, { devCatalog }] = await Promise.all([
          import('../pages/dev/fixtureLessons'),
          import('../pages/dev/fixtureCatalog'),
        ]);
        if (devLesson.id === lessonId) return devLesson;
        // As demais lições do catálogo de dev reaproveitam os exercícios da lição de fixture.
        const entry = devCatalog.flatMap((u) => u.lessons).find((l) => l.id === lessonId);
        return entry === undefined ? null : { ...devLesson, ...entry };
      }
    : (lessonId) =>
        import('../content/realContent').then((m) => m.realContentLoaders.lesson(lessonId));

export function useLesson(
  lessonId: string | undefined,
  load: LessonLoader = defaultLessonLoader,
  attempt = 0,
): LessonLoad {
  const [result, setResult] = useState<{ key: string; value: LessonLoad } | null>(null);
  const key = `${lessonId ?? ''}#${attempt}`;

  useEffect(() => {
    let cancelled = false;
    if (lessonId === undefined) return;
    load(lessonId).then(
      (lesson) => {
        if (!cancelled)
          setResult({
            key,
            value: lesson === null ? { status: 'empty' } : { status: 'ready', lesson },
          });
      },
      () => {
        if (!cancelled) setResult({ key, value: { status: 'error' } });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [lessonId, load, key]);

  if (lessonId === undefined) return { status: 'empty' };
  return result?.key === key ? result.value : { status: 'loading' };
}
