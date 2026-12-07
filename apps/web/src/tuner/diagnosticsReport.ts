/**
 * Modo diagnóstico do afinador (opt-in): guarda as últimas leituras só em memória e monta um
 * texto para o usuário copiar e colar. Nada é enviado a servidor e não há dado pessoal: só
 * frequências, clareza, volume e o resultado exibido, mais o contexto técnico mínimo.
 */

export interface DiagnosticSample {
  /** Segundos desde que o microfone foi ligado. */
  t: number;
  /** Melhor candidato do detector, mesmo rejeitado por clareza baixa (Hz). */
  rawHz: number | null;
  /** Leitura aceita pelo detector (Hz); null = rejeitada ou sem tom. */
  acceptedHz: number | null;
  clarity: number | null;
  /** RMS da janela (0..1). */
  rms: number;
  /** Tempo de cálculo da janela em ms (relógio de 1 ms no worklet; ver `WindowAnalyzer`). */
  computeMs: number;
  /** Duração de um bloco de áudio em ms: o prazo que o cálculo não deve passar. */
  blockMs: number;
  /** O que a tela mostrou naquele quadro (null = "toque uma corda"). */
  shown: { note: string; stringNumber: number | null; cents: number; inTune: boolean } | null;
}

export const DIAGNOSTIC_MAX_SAMPLES = 600;

export interface DiagnosticContext {
  instrument: string;
  fret: string;
  /** 'auto' ou número da corda. */
  target: string;
  a4Hz: number;
  /** Navegador e sistema em grau grosso (sem modelo do aparelho). */
  platform: string;
  /** Data em UTC (AAAA-MM-DD). */
  date: string;
}

/** "Android 14, Chrome 130": versão maior apenas, sem modelo do aparelho nem build. */
export function platformLabel(userAgent: string): string {
  const os = /Android (\d+)/.exec(userAgent)
    ? `Android ${/Android (\d+)/.exec(userAgent)?.[1] ?? ''}`
    : /iPhone|iPad|iPod/.test(userAgent)
      ? 'iOS'
      : /Windows/.test(userAgent)
        ? 'Windows'
        : /Mac OS X/.test(userAgent)
          ? 'macOS'
          : /Linux/.test(userAgent)
            ? 'Linux'
            : 'SO desconhecido';
  const browsers: readonly [RegExp, string][] = [
    [/Edg\/(\d+)/, 'Edge'],
    [/(?:Firefox|FxiOS)\/(\d+)/, 'Firefox'],
    [/(?:Chrome|CriOS)\/(\d+)/, 'Chrome'],
    [/Version\/(\d+)/, 'Safari'],
  ];
  let label = 'navegador desconhecido';
  let major = '';
  for (const [pattern, name] of browsers) {
    const m = pattern.exec(userAgent);
    if (m) {
      label = name;
      major = ` ${m[1] ?? ''}`;
      break;
    }
  }
  return `${os}, ${label}${major}`;
}

const num = (value: number | null, digits: number): string =>
  value === null ? '' : value.toFixed(digits);

/** Bloco de 128 amostras a 48 kHz, quando o worklet não informa. */
export const DEFAULT_BLOCK_MS = (128 / 48000) * 1000;

/**
 * Resumo do prazo de cálculo. Com relógio de 1 ms cada medida erra até 1 ms, então só conta como
 * "estouro" a janela cujo cálculo, mesmo descontado 1 ms, passou de um bloco de áudio.
 */
export function computeSummary(samples: readonly DiagnosticSample[]): string {
  if (samples.length === 0) return 'calculo: sem leituras';
  const total = samples.reduce((sum, s) => sum + s.computeMs, 0);
  const max = Math.max(...samples.map((s) => s.computeMs));
  const blockMs = samples.at(-1)?.blockMs ?? DEFAULT_BLOCK_MS;
  const over = samples.filter((s) => s.computeMs - 1 > blockMs).length;
  return `calculo por janela (relogio de 1 ms): media ${(total / samples.length).toFixed(1)} ms, max ${max.toFixed(1)} ms; bloco de audio ${blockMs.toFixed(2)} ms; janelas acima do bloco: ${over} de ${samples.length}`;
}

export const DIAGNOSTIC_HEADER =
  't_s;bruta_hz;aceita_hz;clareza;rms;calc_ms;nota;corda;cents;afinada';

/** Texto colável: cabeçalho de contexto + uma linha CSV (;) por leitura, as mais recentes. */
export function formatDiagnosticReport(
  samples: readonly DiagnosticSample[],
  context: DiagnosticContext,
): string {
  const tail = samples.slice(-DIAGNOSTIC_MAX_SAMPLES);
  const lines = [
    'CifrAI afinador: diagnostico v2',
    `data: ${context.date}`,
    `plataforma: ${context.platform}`,
    `instrumento: ${context.instrument}; casa: ${context.fret}; corda: ${context.target}; A4: ${context.a4Hz} Hz`,
    `leituras: ${tail.length}`,
    computeSummary(tail),
    DIAGNOSTIC_HEADER,
    ...tail.map((s) =>
      [
        s.t.toFixed(2),
        num(s.rawHz, 2),
        num(s.acceptedHz, 2),
        num(s.clarity, 3),
        s.rms.toFixed(4),
        s.computeMs.toFixed(1),
        s.shown?.note ?? '',
        s.shown === null || s.shown.stringNumber === null ? '' : String(s.shown.stringNumber),
        s.shown ? s.shown.cents.toFixed(1) : '',
        s.shown ? (s.shown.inTune ? '1' : '0') : '',
      ].join(';'),
    ),
  ];
  return lines.join('\n');
}
