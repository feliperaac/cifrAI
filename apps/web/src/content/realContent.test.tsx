import { render, screen } from '@testing-library/react';
import { UnitSchema, type Unit } from '@cifrai/content';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { defaultCurriculumLoader } from '../path/catalog';
import { PathSection } from '../path/PathSection';
import { defaultLessonLoader } from '../lesson/useLesson';
import { createContentLoaders, realContentLoaders, type UnitModules } from './realContent';

const UNITS_DIR = join(__dirname, '../../../../packages/content/units');
const unitFiles = readdirSync(UNITS_DIR).filter((f) => f.endsWith('.json'));

describe('conteúdo empacotado (units/*.json)', () => {
  it.each(unitFiles)('%s valida contra o schema do @cifrai/content', (file) => {
    const raw: unknown = JSON.parse(readFileSync(join(UNITS_DIR, file), 'utf8'));
    expect(UnitSchema.safeParse(raw).success).toBe(true);
  });

  it('currículo real: U0 primeiro, 5 lições e 41 exercícios, metadados sem exercícios', async () => {
    const units = await realContentLoaders.curriculum();
    expect(units[0]?.id).toBe('u00');
    expect(units[0]?.title).toBe('Conhecendo o violão e como segurar');
    expect(units[0]?.lessons).toHaveLength(5);
    expect(units[0]?.lessons.reduce((n, l) => n + l.exerciseCount, 0)).toBe(41);
    expect(units[0]?.lessons[0]).not.toHaveProperty('exercises');
    expect(units.map((u) => u.id)).toEqual([...units.map((u) => u.id)].sort());
  });

  it('lição completa para o player: exerciseCount bate com a lista', async () => {
    const all = await Promise.all(
      ['u00.l01', 'u00.l02', 'u00.l03', 'u00.l04', 'u00.l05'].map((id) =>
        realContentLoaders.lesson(id),
      ),
    );
    expect(all.every((l) => l !== null)).toBe(true);
    expect(all.reduce((n, l) => n + (l?.exercises.length ?? 0), 0)).toBe(41);
    expect(all.every((l) => l?.exerciseCount === l?.exercises.length)).toBe(true);
  });

  it('lição inexistente (ou de unidade inexistente) vira null (estado "empty")', async () => {
    expect(await realContentLoaders.lesson('u00.l99')).toBeNull();
    expect(await realContentLoaders.lesson('u77.l01')).toBeNull();
    expect(await realContentLoaders.lesson('lixo')).toBeNull();
  });

  it('erro ao carregar a unidade propaga (estado "error")', async () => {
    const broken: UnitModules = { '/x/u00.json': () => Promise.reject(new Error('chunk')) };
    const loaders = createContentLoaders(broken);
    await expect(loaders.curriculum()).rejects.toThrow('chunk');
    await expect(loaders.lesson('u00.l01')).rejects.toThrow('chunk');
  });

  it('ordena as unidades pelo ID, não pela ordem das chaves', async () => {
    const unit = (id: string) => () => Promise.resolve({ ...fakeUnit, id } as unknown as Unit);
    const loaders = createContentLoaders({
      '/a/u02.json': unit('u02'),
      '/a/u01.json': unit('u01'),
    });
    expect((await loaders.curriculum()).map((u) => u.id)).toEqual(['u01', 'u02']);
  });
});

const fakeUnit = { id: 'u00', title: 't', description: 'd', lessons: [] };

describe('padrão por ambiente', () => {
  it('sem VITE_DEV_FIXTURES os carregadores padrão servem o conteúdo real, nunca u97..u99', async () => {
    const units = await defaultCurriculumLoader();
    expect(units.map((u) => u.id)).not.toContain('u99');
    expect(units[0]?.id).toBe('u00');
    expect(await defaultLessonLoader('u99.l01')).toBeNull();
    expect((await defaultLessonLoader('u00.l01'))?.exercises.length).toBe(8);
  });

  it('a trilha renderiza a U0 real em lista (sem fixture)', async () => {
    render(
      <MemoryRouter>
        <PathSection />
      </MemoryRouter>,
    );
    expect(await screen.findByText('Conhecendo o violão e como segurar')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Lição 1: As partes do violão/ })).toBeInTheDocument();
    expect(
      screen.getAllByRole('link').length + screen.getAllByRole('button').length,
    ).toBeGreaterThanOrEqual(5);
  });
});
