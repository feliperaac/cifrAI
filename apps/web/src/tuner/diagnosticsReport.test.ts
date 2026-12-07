import { describe, expect, it } from 'vitest';
import {
  computeSummary,
  DIAGNOSTIC_MAX_SAMPLES,
  formatDiagnosticReport,
  platformLabel,
  type DiagnosticSample,
} from './diagnosticsReport';

const sample = (i: number, over: Partial<DiagnosticSample> = {}): DiagnosticSample => ({
  t: i * 0.0427,
  rawHz: 82.41,
  acceptedHz: 82.41,
  clarity: 0.98,
  rms: 0.03,
  computeMs: 2,
  blockMs: 2.67,
  shown: { note: 'E2', stringNumber: 6, cents: -1.2, inTune: true },
  ...over,
});

const context = {
  instrument: 'guitar',
  fret: 'open',
  target: 'auto',
  a4Hz: 440,
  platform: 'Android 14, Chrome 130',
  date: '2026-12-06',
};

describe('formatDiagnosticReport', () => {
  it('monta cabeçalho, colunas e linhas; nulos viram campo vazio', () => {
    const text = formatDiagnosticReport(
      [sample(1), sample(2, { acceptedHz: null, clarity: null, rawHz: null, shown: null })],
      context,
    );
    const lines = text.split('\n');
    expect(lines[0]).toBe('CifrAI afinador: diagnostico v2');
    expect(lines).toContain('plataforma: Android 14, Chrome 130');
    expect(lines).toContain('instrumento: guitar; casa: open; corda: auto; A4: 440 Hz');
    expect(lines).toContain('leituras: 2');
    expect(lines.at(-2)).toBe('0.04;82.41;82.41;0.980;0.0300;2.0;E2;6;-1.2;1');
    expect(lines.at(-1)).toBe('0.09;;;;0.0300;2.0;;;;');
  });

  it('guarda só as últimas 600 leituras (~25 s) e o texto colável segue pequeno', () => {
    const many = Array.from({ length: DIAGNOSTIC_MAX_SAMPLES + 30 }, (_, i) => sample(i));
    const lines = formatDiagnosticReport(many, context).split('\n');
    expect(lines).toContain(`leituras: ${DIAGNOSTIC_MAX_SAMPLES}`);
    expect(lines.length).toBe(7 + DIAGNOSTIC_MAX_SAMPLES);
    expect(DIAGNOSTIC_MAX_SAMPLES).toBe(600);
    expect(new TextEncoder().encode(lines.join('\n')).length).toBeLessThan(40_000);
  });

  it('resume o tempo de cálculo e conta só as janelas que certamente passaram do bloco', () => {
    const samples = [2, 2, 3, 3, 4, 7].map((computeMs, i) => sample(i, { computeMs }));
    expect(computeSummary(samples)).toBe(
      'calculo por janela (relogio de 1 ms): media 3.5 ms, max 7.0 ms; bloco de audio 2.67 ms; janelas acima do bloco: 2 de 6',
    );
    expect(computeSummary([])).toBe('calculo: sem leituras');
    const text = formatDiagnosticReport(samples, context);
    expect(text).toContain('janelas acima do bloco: 2 de 6');
    expect(text.split('\n').at(-1)).toBe('0.21;82.41;82.41;0.980;0.0300;7.0;E2;6;-1.2;1');
  });

  it('não leva modelo do aparelho nem identificação: só SO e navegador, versão maior', () => {
    const ua =
      'Mozilla/5.0 (Linux; Android 14; SM-S911B Build/UP1A.231005.007) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.58 Mobile Safari/537.36';
    const label = platformLabel(ua);
    expect(label).toBe('Android 14, Chrome 130');
    expect(label).not.toMatch(/SM-S911B|Build/);
    expect(
      platformLabel(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('iOS, Safari 17');
    expect(
      platformLabel(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0 Safari/537.36 Edg/130.0',
      ),
    ).toBe('Windows, Edge 130');
    expect(platformLabel('')).toBe('SO desconhecido, navegador desconhecido');
  });
});
