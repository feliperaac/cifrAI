import type { CSSProperties } from 'react';
import type { InstrumentId } from '../audio/tuner';
import { t, tp } from '../i18n';
import { HEADSTOCK_LAYOUT, stringNameOf } from './instruments';

export type TuneDirection = 'low' | 'high' | 'inTune';
export type Turn = 'tighten' | 'loosen';
export type Spin = 'cw' | 'ccw';

const VIEW_W = 360;
const VIEW_H = 348;
const KNOB_X = { left: 52, right: 308 } as const;
const POST_X = { left: 152, right: 208 } as const;
const TONE_X = { left: 122, right: 238 } as const;
const NUT_Y = 330;

/** Linhas (y) das tarraxas por lado; o lado com menos tarraxas fica nas linhas de baixo (perto do braço). */
const ROWS: Record<InstrumentId, { left: readonly number[]; right: readonly number[] }> = {
  guitar: { left: [90, 182, 274], right: [90, 182, 274] },
  bass: { left: [136, 228], right: [136, 228] },
  bass5: { left: [90, 182, 274], right: [182, 274] },
  bass6: { left: [90, 182, 274], right: [90, 182, 274] },
};

/**
 * Sentido do giro visto de frente. Apertar = subir o tom: tarraxas da esquerda giram no sentido
 * anti-horário e as da direita no horário (a convenção comum de violões 3+3); afrouxar inverte.
 */
export const spinFor = (side: 'left' | 'right', turn: Turn): Spin =>
  (turn === 'tighten') === (side === 'right') ? 'cw' : 'ccw';

export const turnFor = (direction: TuneDirection | null): Turn | null =>
  direction === 'low' ? 'tighten' : direction === 'high' ? 'loosen' : null;

interface Slot {
  n: number;
  side: 'left' | 'right';
  y: number;
}

const slotsFor = (instrument: InstrumentId): Slot[] => {
  const rows = ROWS[instrument];
  const layout = HEADSTOCK_LAYOUT[instrument];
  const side = (list: readonly number[], s: 'left' | 'right') =>
    list.map((n, i) => ({ n, side: s, y: rows[s][i] ?? 0 }));
  return [...side(layout.left, 'left'), ...side(layout.right, 'right')];
};

const pct = (value: number, total: number): string => `${(value / total) * 100}%`;

const BODY =
  'M104 30 C150 12 210 12 256 30 L250 296 C248 312 224 318 220 330 L220 348 L140 348 L140 330 C136 318 112 312 110 296 Z';

function Strings({ slots, instrument }: { slots: Slot[]; instrument: InstrumentId }) {
  // Da mais grave à mais aguda, da esquerda para a direita no cavalete (nut).
  const order = [...slots].sort((a, b) => b.n - a.n);
  const gap = instrument === 'bass' ? 12 : 8;
  return (
    <>
      {order.map((slot, i) => {
        const nutX = 180 + (i - (order.length - 1) / 2) * gap;
        return (
          <line
            key={slot.n}
            className="hs-string"
            data-n={slot.n}
            x1={nutX}
            y1={NUT_Y + 4}
            x2={POST_X[slot.side]}
            y2={slot.y}
          />
        );
      })}
    </>
  );
}

function TurnArrow({ spin }: { spin: Spin }) {
  return (
    <g className="hs-arc" transform={spin === 'ccw' ? 'scale(-1 1)' : undefined}>
      <path d="M0 -28 A28 28 0 1 1 -28 0" />
      <path d="M-35 -3 L-28 -10 L-21 -3" />
    </g>
  );
}

export interface HeadstockProps {
  instrument: InstrumentId;
  /** 'auto' ou número da corda escolhida. */
  target: 'auto' | number;
  /** Corda ouvida/alvo no momento (destaque), ou null. */
  detected: number | null;
  direction: TuneDirection | null;
  /** |cents| controla a velocidade do giro. */
  cents: number | null;
  reducedMotion: boolean;
  playingTone: number | null;
  toneBlocked: boolean;
  onSelect: (n: number) => void;
  onTone: (n: number) => void;
}

const SpeakerIcon = () => (
  <svg
    viewBox="0 0 24 24"
    width="1.4em"
    height="1.4em"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    <path d="M4 9v6h4l5 4V5L8 9H4Z" />
    <path d="M16.5 9a4 4 0 0 1 0 6" />
  </svg>
);

export function Headstock({
  instrument,
  target,
  detected,
  direction,
  cents,
  reducedMotion,
  playingTone,
  toneBlocked,
  onSelect,
  onTone,
}: HeadstockProps) {
  const slots = slotsFor(instrument);
  const turn = turnFor(direction);
  const fast = cents !== null && Math.abs(cents) > 25;

  return (
    <div
      className="headstock"
      data-instrument={instrument}
      data-motion={reducedMotion ? 'reduced' : 'full'}
    >
      <svg
        className="headstock__svg"
        viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
        aria-hidden="true"
        focusable="false"
      >
        <path className="hs-body" d={BODY} />
        <path className="hs-inlay" d="M180 40 L192 54 L180 68 L168 54 Z" />
        <rect className="hs-nut" x="140" y={NUT_Y - 4} width="80" height="8" rx="3" />
        <Strings slots={slots} instrument={instrument} />
        {slots.map((slot) => {
          const isDetected = detected === slot.n;
          const slotTurn = isDetected ? turn : null;
          const spin = slotTurn ? spinFor(slot.side, slotTurn) : null;
          const style = { '--hs-spin': fast ? '0.7s' : '1.6s' } as CSSProperties;
          return (
            <g key={slot.n} data-string={slot.n}>
              <line
                className="hs-shaft"
                x1={KNOB_X[slot.side]}
                x2={POST_X[slot.side]}
                y1={slot.y}
                y2={slot.y}
              />
              <circle className="hs-post" cx={POST_X[slot.side]} cy={slot.y} r="6" />
              <g
                className="hs-knob"
                transform={`translate(${KNOB_X[slot.side]} ${slot.y})`}
                data-detected={isDetected}
                data-selected={target === slot.n}
                data-turn={slotTurn ?? (isDetected && direction === 'inTune' ? 'inTune' : 'none')}
                data-spin={spin ?? 'none'}
                style={style}
              >
                <circle className="hs-knob__ring" r="23" />
                <g className="hs-rotor">
                  <rect x="-20" y="-7" width="40" height="14" rx="7" />
                  <circle cx="-14" cy="0" r="2.6" />
                </g>
                {spin && <TurnArrow spin={spin} />}
              </g>
              {isDetected && direction !== null && (
                <g
                  className="hs-pill"
                  data-direction={direction}
                  transform={`translate(${KNOB_X[slot.side]} ${slot.y - 41})`}
                >
                  <rect x="-33" y="-9" width="66" height="18" rx="9" />
                  <text textAnchor="middle" y="4.5">
                    {direction === 'inTune'
                      ? `✓ ${t('tuner.inTune')}`
                      : t(turn === 'tighten' ? 'tuner.turn.tighten' : 'tuner.turn.loosen')}
                  </text>
                </g>
              )}
            </g>
          );
        })}
      </svg>

      {slots.map((slot) => {
        const name = stringNameOf(instrument, slot.n);
        const playing = playingTone === slot.n;
        return (
          <div key={slot.n} className="hs-slot" data-n={slot.n}>
            <button
              type="button"
              className="hs-knobbtn"
              aria-pressed={target === slot.n}
              aria-label={tp('tuner.target.stringShort', { n: slot.n, name })}
              data-detected={detected === slot.n}
              style={{
                left: pct(KNOB_X[slot.side], VIEW_W),
                top: pct(slot.y, VIEW_H),
              }}
              onClick={() => onSelect(slot.n)}
            >
              <span className="hs-knobbtn__n" aria-hidden="true">
                {slot.n}
              </span>
              <span className="hs-knobbtn__name" aria-hidden="true">
                {name}
              </span>
            </button>
            <button
              type="button"
              className="hs-tonebtn"
              aria-pressed={playing}
              aria-disabled={toneBlocked || undefined}
              aria-label={tp('tuner.tone.play', { name })}
              style={{
                left: pct(TONE_X[slot.side], VIEW_W),
                top: pct(slot.y, VIEW_H),
              }}
              onClick={() => onTone(slot.n)}
            >
              <SpeakerIcon />
            </button>
          </div>
        );
      })}
    </div>
  );
}
