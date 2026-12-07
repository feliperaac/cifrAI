/**
 * Detecta o ataque da palhetada pelo volume (RMS por janela) e pede para ignorar as leituras
 * seguintes. Na corda grave a tensão cai depois do ataque e o tom começa +7 a +9 cents acima
 * do valor de repouso: a leitura está certa, mas a agulha "pula" de desafinada para afinada.
 */

export interface AttackGateOptions {
  /** Subida de volume (RMS atual / RMS da janela anterior) que caracteriza um ataque. */
  riseRatio?: number;
  /** RMS mínimo para contar como ataque (ignora flutuação do ruído de fundo). */
  minRms?: number;
  /**
   * Leituras ignoradas a partir do ataque (a leitura do ataque conta). Cada leitura = 1 hop
   * (2048 amostras: ~43 ms a 48 kHz), logo 5 = ~215 ms.
   */
  settleReadings?: number;
}

export const DEFAULT_ATTACK_GATE_OPTIONS: Required<AttackGateOptions> = {
  riseRatio: 1.8,
  minRms: 0.01,
  settleReadings: 5,
};

export class AttackGate {
  private readonly opts: Required<AttackGateOptions>;
  private previousRms = 0;
  private remaining = 0;

  constructor(options: AttackGateOptions = {}) {
    this.opts = { ...DEFAULT_ATTACK_GATE_OPTIONS, ...options };
  }

  /** Registra o RMS de uma janela; `true` = ignore a leitura desta janela. */
  push(rms: number): boolean {
    const attack = rms >= this.opts.minRms && rms > this.previousRms * this.opts.riseRatio;
    this.previousRms = rms;
    if (attack) this.remaining = this.opts.settleReadings;
    if (this.remaining === 0) return false;
    this.remaining -= 1;
    return true;
  }

  /** Ainda dentro do trecho ignorado (a próxima leitura também será ignorada). */
  get settling(): boolean {
    return this.remaining > 0;
  }
}
