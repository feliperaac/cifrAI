import type { Unit } from '@cifrai/content';
import { buildCatalog } from '../content/catalog.js';

const lesson = (
  id: string,
  over: { xp: number; exerciseCount: number; status?: 'active' | 'retired' },
) => ({
  id,
  title: `Licao ${id}`,
  objective: `Objetivo ${id}`,
  category: 'concept',
  status: over.status ?? 'active',
  xp: over.xp,
  exerciseCount: over.exerciseCount,
  prerequisites: [],
  exercises: [],
});

/** Catalogo minimo de teste (so os campos que o servidor usa). */
export const TEST_UNITS = [
  {
    schemaVersion: 1,
    courseId: 'c01',
    id: 'u01',
    title: 'Primeiros passos',
    description: 'Unidade de teste',
    lessons: [
      lesson('u01.l01', { xp: 20, exerciseCount: 5 }),
      lesson('u01.l02', { xp: 30, exerciseCount: 5 }),
      lesson('u01.l03', { xp: 10, exerciseCount: 3, status: 'retired' }),
      lesson('u01.l04', { xp: 100, exerciseCount: 5 }),
    ],
  },
] as unknown as Unit[];

export const testCatalog = () => buildCatalog(TEST_UNITS, 'c01');
