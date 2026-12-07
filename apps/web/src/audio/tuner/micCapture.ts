import type { PitchMessage, WindowAnalyzerOptions } from './windowAnalyzer';
import type { PitchReading } from './pitch';

export type MicErrorCode =
  'unsupported' | 'insecure-context' | 'permission-denied' | 'no-device' | 'device-busy' | 'failed';

export class MicError extends Error {
  constructor(
    readonly code: MicErrorCode,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'MicError';
  }
}

/** Dados extras de cada análise, usados pelo modo diagnóstico. */
export interface PitchDetailInfo {
  /** Melhor candidato mesmo quando rejeitado por clareza baixa. */
  candidate: PitchReading | null;
  rms: number;
  /** Duração de um bloco de áudio em ms (prazo do cálculo). */
  blockMs?: number;
}

export interface PitchSourceHandlers {
  /** `null` = silêncio/ruído na janela. */
  onReading(reading: PitchReading | null, computeMs: number, detail?: PitchDetailInfo): void;
  /** Stream encerrado de fora (aparelho desconectado, permissão revogada). */
  onEnded?(): void;
}

/** Interface mockável: o hook `useTuner` (F3-04) depende só disto. */
export interface PitchSource {
  /** Deve ser chamado dentro de um gesto do usuário (iOS/Safari exigem para o AudioContext). */
  start(handlers: PitchSourceHandlers): Promise<void>;
  /** Para o worklet, `track.stop()` em todas as trilhas e fecha o contexto. Idempotente. */
  stop(): Promise<void>;
  readonly running: boolean;
}

/** Restrições que não podem ligar: esses filtros distorcem o pitch de instrumentos. */
export const TUNER_AUDIO_CONSTRAINTS: MediaStreamConstraints = {
  audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
};

export interface MicCaptureDeps {
  mediaDevices?: Pick<MediaDevices, 'getUserMedia'> | undefined;
  createContext?: () => AudioContext;
  /** URL do módulo do worklet (`?worker&url` do Vite). */
  workletUrl: string;
  processorName: string;
  analyzer?: WindowAnalyzerOptions;
  isSecureContext?: boolean;
}

export function mapGetUserMediaError(error: unknown): MicError {
  const name = error instanceof DOMException || error instanceof Error ? error.name : '';
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
    case 'PermissionDeniedError':
      return new MicError('permission-denied');
    case 'NotFoundError':
    case 'DevicesNotFoundError':
    case 'OverconstrainedError':
      return new MicError('no-device');
    case 'NotReadableError':
    case 'AbortError':
    case 'TrackStartError':
      return new MicError('device-busy');
    default:
      return new MicError('failed', error instanceof Error ? error.message : undefined);
  }
}

export function createMicPitchSource(deps: MicCaptureDeps): PitchSource {
  let stream: MediaStream | null = null;
  let context: AudioContext | null = null;
  let node: AudioWorkletNode | null = null;
  let running = false;
  let starting = false;

  const release = async (): Promise<void> => {
    running = false;
    if (node) {
      node.port.onmessage = null;
      node.disconnect();
      node = null;
    }
    stream?.getTracks().forEach((t) => {
      t.onended = null;
      t.stop();
    });
    stream = null;
    const ctx = context;
    context = null;
    if (ctx && ctx.state !== 'closed') await ctx.close().catch(() => undefined);
  };

  return {
    get running() {
      return running;
    },

    async start(handlers) {
      if (running || starting) return;
      const mediaDevices =
        'mediaDevices' in deps ? deps.mediaDevices : globalThis.navigator?.mediaDevices;
      const secure = deps.isSecureContext ?? globalThis.isSecureContext ?? true;
      if (!secure) throw new MicError('insecure-context');
      if (!mediaDevices?.getUserMedia) throw new MicError('unsupported');
      const create = deps.createContext ?? (() => new AudioContext({ latencyHint: 'interactive' }));

      starting = true;
      try {
        try {
          stream = await mediaDevices.getUserMedia(TUNER_AUDIO_CONSTRAINTS);
        } catch (error) {
          throw mapGetUserMediaError(error);
        }
        try {
          context = create();
          // Contexto criado dentro do gesto; resume cobre o estado 'suspended' (iOS/autoplay).
          if (context.state === 'suspended') await context.resume();
          await context.audioWorklet.addModule(deps.workletUrl);
          node = new AudioWorkletNode(context, deps.processorName, {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [1],
            processorOptions: deps.analyzer ?? {},
          });
        } catch (error) {
          throw error instanceof MicError ? error : new MicError('failed', String(error));
        }
        node.port.onmessage = (event: MessageEvent<PitchMessage>) => {
          const msg = event.data;
          if (msg.type === 'pitch') {
            handlers.onReading(msg.reading, msg.computeMs, {
              candidate: msg.candidate ?? null,
              rms: msg.rms ?? 0,
              ...(msg.blockMs === undefined ? {} : { blockMs: msg.blockMs }),
            });
          }
        };
        const source = context.createMediaStreamSource(stream);
        // Saída muda: alguns navegadores só processam o nó se ele chegar ao destino.
        const mute = context.createGain();
        mute.gain.value = 0;
        source.connect(node);
        node.connect(mute).connect(context.destination);
        for (const track of stream.getAudioTracks()) {
          track.onended = () => {
            void release().then(() => handlers.onEnded?.());
          };
        }
        running = true;
      } catch (error) {
        await release();
        throw error;
      } finally {
        starting = false;
      }
    },

    stop: release,
  };
}
