import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { validateUnitsDir, type Unit } from '@cifrai/content';
import { canonicalJson, type CurriculumResponse } from '@cifrai/shared';

/** Lição como o servidor a enxerga: só o que XP, plausibilidade e catálogo precisam. */
export interface CatalogLesson {
  id: string;
  unitId: string;
  status: 'active' | 'retired';
  xp: number;
  exerciseCount: number;
}

export interface ContentCatalog {
  /** Versao das REGRAS de derivacao (ids, estado, XP, exercicios); nao muda com titulo ou texto. */
  version: string;
  /** ETag HTTP forte do curriculo serializado (titulos, objetivos e pre-requisitos incluidos). */
  etag: string;
  lessonById(id: string): CatalogLesson | undefined;
  /** Resposta de `GET /v1/curriculum`: trilha com lições ativas + aposentadas à parte. */
  curriculum: CurriculumResponse;
}

export class ContentLoadError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Conteudo invalido: ${problems.join('; ')}`);
    this.name = 'ContentLoadError';
  }
}

/** Padrão a partir do cwd da API (`apps/api`), tanto no dev quanto nos testes. */
export const DEFAULT_CONTENT_DIR = resolve(process.cwd(), '../../packages/content/units');

export function buildCatalog(units: readonly Unit[], courseId: string | null): ContentCatalog {
  const lessons = new Map<string, CatalogLesson>();
  const retired: CurriculumResponse['retiredLessons'] = [];
  const trail: CurriculumResponse['units'] = [];

  for (const unit of units) {
    const active: CurriculumResponse['units'][number]['lessons'] = [];
    for (const lesson of unit.lessons) {
      lessons.set(lesson.id, {
        id: lesson.id,
        unitId: unit.id,
        status: lesson.status,
        xp: lesson.xp,
        exerciseCount: lesson.exerciseCount,
      });
      if (lesson.status === 'retired') {
        retired.push({ id: lesson.id, xp: lesson.xp, exerciseCount: lesson.exerciseCount });
      } else {
        active.push({
          id: lesson.id,
          title: lesson.title,
          objective: lesson.objective,
          category: lesson.category,
          xp: lesson.xp,
          exerciseCount: lesson.exerciseCount,
          prerequisites: lesson.prerequisites,
        });
      }
    }
    trail.push({ id: unit.id, title: unit.title, description: unit.description, lessons: active });
  }

  // Versao = hash do que o servidor usa para derivar (ids, estado, XP, exercicios): muda quando as regras mudam.
  const fingerprint = [...lessons.values()]
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map((l) => `${l.id}|${l.status}|${l.xp}|${l.exerciseCount}`)
    .join('\n');
  const version = createHash('sha256').update(fingerprint).digest('hex').slice(0, 12);

  const curriculum: CurriculumResponse = {
    contentVersion: version,
    courseId,
    units: trail,
    retiredLessons: retired,
  };
  // ETag = hash do que o cliente recebe: qualquer mudanca visivel invalida o cache, mesmo sem mudar `version`.
  const etag = `"${createHash('sha256').update(canonicalJson(curriculum)).digest('hex').slice(0, 32)}"`;

  return {
    version,
    etag,
    lessonById: (id) => lessons.get(id),
    curriculum,
  };
}

export const emptyCatalog = (): ContentCatalog => buildCatalog([], null);

/**
 * Carrega e valida `units/*.json` com o mesmo validador do `content:validate`. Diretório ausente ou
 * conteúdo inválido derruba a subida: um catálogo vazio por engano faria o sync rejeitar (de forma
 * definitiva) eventos legítimos. Diretório existente e vazio é válido (ainda não há currículo).
 *
 * `extraDirs` (só dev, `CONTENT_EXTRA_DIRS`) acrescenta unidades de outros diretórios, cada um
 * validado à parte (ex.: `dev-units`, as unidades de fixture u97..u99 do web). O curso e a ordem
 * vêm do diretório principal; um ID de unidade repetido entre diretórios derruba a subida.
 */
export function loadContentCatalog(
  dir: string = DEFAULT_CONTENT_DIR,
  extraDirs: readonly string[] = [],
): ContentCatalog {
  const units: Unit[] = [];
  let courseId: string | null = null;
  for (const [index, d] of [dir, ...extraDirs].entries()) {
    if (!existsSync(d)) {
      throw new ContentLoadError([
        index === 0
          ? `diretorio de conteudo nao encontrado (CONTENT_DIR)`
          : `diretorio de conteudo extra nao encontrado (CONTENT_EXTRA_DIRS)`,
      ]);
    }
    const result = validateUnitsDir(d);
    if (!result.ok) {
      throw new ContentLoadError(
        result.issues
          .slice(0, 5)
          .map((i) => `${i.file}${i.path ? ` > ${i.path}` : ''}: ${i.message}`),
      );
    }
    if (index === 0) courseId = result.course?.id ?? null;
    for (const unit of result.course?.units ?? []) {
      if (units.some((u) => u.id === unit.id)) {
        throw new ContentLoadError([`unidade ${unit.id} repetida entre os diretorios de conteudo`]);
      }
      units.push(unit);
    }
  }
  return buildCatalog(units, courseId);
}
