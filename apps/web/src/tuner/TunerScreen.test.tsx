import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MicError,
  TunerTracker,
  type MicErrorCode,
  type PitchSourceHandlers,
} from '../audio/tuner';
import type { ReferenceToneControls } from '../audio/tuner/useReferenceTone';
import { A4_STORAGE_KEY } from '../audio/tuner/referencePitch';
import { t, tp } from '../i18n';
import { TunerScreen } from './TunerScreen';
import type { TunerEngine } from './useTuner';

interface FakeSource {
  handlers: PitchSourceHandlers | null;
  running: boolean;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}

function makeEngine(failWith?: MicErrorCode) {
  const sources: FakeSource[] = [];
  const trackers: TunerTracker[] = [];
  const engine: TunerEngine = {
    createSource: () => {
      const source: FakeSource = {
        handlers: null,
        running: false,
        start: vi.fn(async (h: PitchSourceHandlers) => {
          if (failWith) throw new MicError(failWith);
          source.handlers = h;
          source.running = true;
        }),
        stop: vi.fn(async () => {
          source.running = false;
        }),
      };
      sources.push(source);
      return source as unknown as ReturnType<TunerEngine['createSource']>;
    },
    createTracker: (target, config) => {
      const tr = new TunerTracker({ target, ...(config ?? {}) });
      trackers.push(tr);
      return tr;
    },
    isMicError: (e) => (e instanceof MicError ? e.code : null),
  };
  return { engine, sources, trackers };
}

const makeTone = (): ReferenceToneControls => ({
  playingString: null,
  playingInstrument: null,
  error: null,
  playString: vi.fn(),
  stop: vi.fn(),
});

function setup(failWith?: MicErrorCode, tone = makeTone()) {
  const fake = makeEngine(failWith);
  const view = render(
    <TunerScreen
      tunerOptions={{ loadEngine: () => Promise.resolve(fake.engine) }}
      useReferenceTone={() => tone}
    />,
  );
  return { ...fake, tone, ...view };
}

const feed = (source: FakeSource, hz: number | null, times = 6) => {
  act(() => {
    for (let i = 0; i < times; i += 1) {
      source.handlers?.onReading(hz === null ? null : { frequency: hz, clarity: 0.99 }, 1);
    }
  });
};

beforeEach(() => localStorage.clear());
afterEach(() => vi.useRealTimers());

describe('TunerScreen', () => {
  it('começa em repouso, com aviso de privacidade e sem pedir microfone', () => {
    const { sources } = setup();
    expect(screen.getByRole('heading', { level: 1, name: t('tuner.title') })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: t('tuner.start') })).toBeInTheDocument();
    expect(screen.getByText(t('tuner.privacy'))).toBeInTheDocument();
    expect(sources).toHaveLength(0);
  });

  it('liga no clique, mostra repouso e depois a leitura de uma corda afinada', async () => {
    const user = userEvent.setup();
    const { sources, tone } = setup();
    await user.click(screen.getByRole('button', { name: t('tuner.start') }));
    expect(tone.stop).toHaveBeenCalled();
    expect(await screen.findByText(t('tuner.rest'))).toBeInTheDocument();
    feed(sources[0]!, 82.41);
    expect(screen.getByText(t('tuner.inTune'))).toBeInTheDocument();
    expect(screen.getByText('Mi')).toBeInTheDocument();
    expect(screen.getByText('Corda 6: Mi grave')).toBeInTheDocument();
    expect(screen.getByText(/82,4 Hz/)).toBeInTheDocument();
  });

  it('logo após a palhetada, sem nota na tela, mostra "ouvindo" e depois a leitura estável', async () => {
    const user = userEvent.setup();
    const { sources } = setup();
    await user.click(screen.getByRole('button', { name: t('tuner.start') }));
    await screen.findByText(t('tuner.rest'));
    const read = (hz: number | null, rms: number) =>
      act(() => {
        sources[0]!.handlers!.onReading(hz === null ? null : { frequency: hz, clarity: 0.97 }, 1, {
          candidate: null,
          rms,
        });
      });
    read(null, 0.004);
    // Ataque: 1º quadro como f0/3 (aceito pelo detector) não pode virar leitura.
    read(109.8, 0.21);
    expect(screen.getByText(t('tuner.settling'))).toBeInTheDocument();
    expect(screen.queryByText(t('tuner.rest'))).not.toBeInTheDocument();
    for (let i = 0; i < 4; i += 1) read(329.63 * 2 ** (8 / 1200), 0.2);
    expect(screen.queryByText('Corda 5: Lá')).not.toBeInTheDocument();
    for (let i = 0; i < 3; i += 1) read(329.63 * 2 ** (3 / 1200), 0.1);
    expect(screen.queryByText(t('tuner.settling'))).not.toBeInTheDocument();
    expect(screen.getByText(t('tuner.inTune'))).toBeInTheDocument();
    expect(screen.getByText(/Corda 1/)).toBeInTheDocument();
  });

  it('indica afinação baixa e alta com texto', async () => {
    const user = userEvent.setup();
    const { sources } = setup();
    await user.click(screen.getByRole('button', { name: t('tuner.start') }));
    await screen.findByText(t('tuner.rest'));
    feed(sources[0]!, 82.41 * 2 ** (-20 / 1200));
    expect(screen.getByText(t('tuner.low'))).toBeInTheDocument();
    feed(sources[0]!, 82.41 * 2 ** (30 / 1200), 12);
    expect(screen.getByText(t('tuner.high'))).toBeInTheDocument();
  });

  it('volta ao repouso quando o silêncio persiste', async () => {
    const user = userEvent.setup();
    const { sources } = setup();
    await user.click(screen.getByRole('button', { name: t('tuner.start') }));
    await screen.findByText(t('tuner.rest'));
    feed(sources[0]!, 82.41);
    feed(sources[0]!, null, 8);
    expect(screen.getByText(t('tuner.rest'))).toBeInTheDocument();
  });

  it.each([
    ['permission-denied', 'tuner.error.permission-denied'],
    ['no-device', 'tuner.error.no-device'],
    ['insecure-context', 'tuner.error.insecure-context'],
    ['device-busy', 'tuner.error.device-busy'],
    ['unsupported', 'tuner.error.unsupported'],
    ['failed', 'tuner.error.failed'],
  ] as const)('mostra mensagem clara para %s', async (code, key) => {
    const user = userEvent.setup();
    setup(code);
    await user.click(screen.getByRole('button', { name: t('tuner.start') }));
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText(t(key))).toBeInTheDocument();
    expect(within(alert).getByRole('button', { name: t('ui.retry') })).toBeInTheDocument();
  });

  it('troca de corda marca aria-pressed e reinicia a leitura no tracker', async () => {
    const user = userEvent.setup();
    const { trackers } = setup();
    await user.click(screen.getByRole('button', { name: t('tuner.start') }));
    await screen.findByText(t('tuner.rest'));
    const group = screen.getByRole('group', { name: t('tuner.target.label') });
    const auto = within(group).getByRole('button', { name: t('tuner.target.auto') });
    expect(auto).toHaveAttribute('aria-pressed', 'true');
    const spy = vi.spyOn(trackers[0]!, 'setTarget');
    const la = within(group).getByRole('button', { name: '5ª Lá' });
    await user.click(la);
    expect(spy).toHaveBeenCalledWith(5);
    expect(la).toHaveAttribute('aria-pressed', 'true');
    expect(auto).toHaveAttribute('aria-pressed', 'false');
  });

  it('desligar libera o microfone', async () => {
    const user = userEvent.setup();
    const { sources } = setup();
    await user.click(screen.getByRole('button', { name: t('tuner.start') }));
    await user.click(await screen.findByRole('button', { name: t('tuner.stop') }));
    expect(sources[0]!.stop).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: t('tuner.start') })).toBeInTheDocument();
  });

  it('para o microfone ao desmontar e quando a aba fica oculta', async () => {
    const user = userEvent.setup();
    const { sources, unmount } = setup();
    await user.click(screen.getByRole('button', { name: t('tuner.start') }));
    await screen.findByText(t('tuner.rest'));
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(sources[0]!.stop).toHaveBeenCalledTimes(1);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });

    await user.click(screen.getByRole('button', { name: t('tuner.start') }));
    await screen.findByText(t('tuner.rest'));
    unmount();
    expect(sources[1]!.stop).toHaveBeenCalled();
  });

  it('botões de tom tocam a corda e ficam bloqueados com o microfone ligado', async () => {
    const user = userEvent.setup();
    const { tone } = setup();
    const toneGroup = screen.getByRole('group', { name: t('tuner.target.label') });
    await user.click(within(toneGroup).getByRole('button', { name: 'Ouvir Mi grave' }));
    expect(tone.playString).toHaveBeenCalledWith(6, 'guitar');

    await user.click(screen.getByRole('button', { name: t('tuner.start') }));
    await screen.findByText(t('tuner.rest'));
    const blocked = within(toneGroup).getByRole('button', { name: 'Ouvir Lá' });
    expect(blocked).toHaveAttribute('aria-disabled', 'true');
    await user.click(blocked);
    expect(tone.playString).toHaveBeenCalledTimes(1);
    expect(screen.getByText(t('tuner.tone.micOn'))).toBeInTheDocument();
  });

  it('marca a corda do tom que está tocando', () => {
    setup(undefined, { ...makeTone(), playingString: 3, playingInstrument: 'guitar' });
    const toneGroup = screen.getByRole('group', { name: t('tuner.target.label') });
    expect(within(toneGroup).getByRole('button', { name: 'Ouvir Sol' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('só anuncia mudanças relevantes na região aria-live', async () => {
    const user = userEvent.setup();
    const { sources } = setup();
    await user.click(screen.getByRole('button', { name: t('tuner.start') }));
    await screen.findByText(t('tuner.rest'));
    vi.useFakeTimers();
    const live = screen.getAllByRole('status')[0]!;
    feed(sources[0]!, 82.41);
    feed(sources[0]!, 82.5, 3);
    expect(live).toBeEmptyDOMElement();
    act(() => {
      vi.advanceTimersByTime(900);
    });
    expect(live).toHaveTextContent('Mi grave afinada.');
  });

  describe('layout: painel de leitura abaixo das tarraxas', () => {
    const dock = () => screen.getByRole('group', { name: t('tuner.reading.label') });
    const follows = (a: Element, b: Element) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

    it('ordem do DOM: instrumento, corda alvo, tarraxas, painel com o microfone', () => {
      setup();
      const instrument = screen.getByRole('button', { name: t('tuner.instrument.guitar') });
      const auto = screen.getByRole('button', { name: t('tuner.target.auto') });
      const knob = screen.getByRole('button', { name: '6ª Mi grave' });
      const mic = screen.getByRole('button', { name: t('tuner.start') });
      expect(follows(instrument, auto)).toBe(true);
      expect(follows(auto, knob)).toBe(true);
      expect(follows(knob, mic)).toBe(true);
      expect(dock()).toContainElement(mic);
      expect(follows(document.querySelector('.headstock')!, dock())).toBe(true);
    });

    it('o painel existe em repouso, ouvindo e com erro, sempre com o botão principal', async () => {
      const user = userEvent.setup();
      const { sources, unmount } = setup();
      expect(within(dock()).getByRole('button', { name: t('tuner.start') })).toBeInTheDocument();
      expect(within(dock()).getByText(t('tuner.privacy'))).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: t('tuner.start') }));
      await screen.findByText(t('tuner.rest'));
      expect(within(dock()).getByText(t('tuner.rest'))).toBeInTheDocument();
      feed(sources[0]!, 82.41 * 2 ** (-20 / 1200));
      expect(within(dock()).getByText(t('tuner.low'))).toBeInTheDocument();
      expect(within(dock()).getByText('Corda 6: Mi grave')).toBeInTheDocument();
      expect(within(dock()).getByRole('button', { name: t('tuner.stop') })).toBeInTheDocument();
      unmount();

      setup('permission-denied');
      await user.click(screen.getByRole('button', { name: t('tuner.start') }));
      const alert = await screen.findByRole('alert');
      expect(dock()).toContainElement(alert);
    });

    it('mostra "ligando" no painel enquanto o microfone abre', async () => {
      const user = userEvent.setup();
      setup();
      await user.click(screen.getByRole('button', { name: t('tuner.start') }));
      expect(dock()).toBeInTheDocument();
    });

    it('o título da página continua acessível e há uma única região aria-live', () => {
      setup();
      expect(screen.getByRole('heading', { level: 1, name: t('tuner.title') })).toBeInTheDocument();
      expect(screen.getAllByRole('status')).toHaveLength(1);
    });

    it('no baixo, a dica fica recolhida até pedir e o toggle fica visível', async () => {
      const user = userEvent.setup();
      setup();
      await user.click(screen.getByRole('button', { name: t('tuner.instrument.bass') }));
      const help = screen.getByRole('button', { name: t('tuner.bass.help') });
      expect(help).toHaveAttribute('aria-expanded', 'false');
      expect(screen.getByText(t('tuner.bass.tip'))).not.toBeVisible();
      await user.click(help);
      expect(help).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByText(t('tuner.bass.tip'))).toBeVisible();
    });
  });

  describe('headstock', () => {
    const knob = (n: number) =>
      document.querySelector<SVGGElement>(`g[data-string="${n}"] .hs-knob`)!;

    it('mostra as 6 tarraxas (3+3) com número e nome, e o SVG é decorativo', () => {
      setup();
      const svg = document.querySelector('.headstock__svg')!;
      expect(svg).toHaveAttribute('aria-hidden', 'true');
      const group = screen.getByRole('group', { name: t('tuner.target.label') });
      for (const n of [1, 2, 3, 4, 5, 6]) {
        expect(within(group).getByRole('button', { name: new RegExp(`^${n}ª `) })).toBeVisible();
      }
      expect(document.querySelectorAll('.hs-knob')).toHaveLength(6);
      expect(screen.getByText('Mi agudo')).toBeInTheDocument();
    });

    it('corda baixa: tarraxa gira para apertar com rótulo Aperte (esquerda anti-horário)', async () => {
      const user = userEvent.setup();
      const { sources } = setup();
      await user.click(screen.getByRole('button', { name: t('tuner.start') }));
      await screen.findByText(t('tuner.rest'));
      feed(sources[0]!, 82.41 * 2 ** (-20 / 1200));
      expect(knob(6)).toHaveAttribute('data-turn', 'tighten');
      expect(knob(6)).toHaveAttribute('data-spin', 'ccw');
      expect(knob(1)).toHaveAttribute('data-turn', 'none');
      expect(document.querySelector('.hs-pill')).toHaveTextContent(t('tuner.turn.tighten'));
      expect(document.querySelector('.headstock')).toHaveAttribute('data-motion', 'full');
    });

    it('corda alta: afrouxa, no sentido contrário; lado direito inverte', async () => {
      const user = userEvent.setup();
      const { sources } = setup();
      await user.click(screen.getByRole('button', { name: t('tuner.start') }));
      await screen.findByText(t('tuner.rest'));
      feed(sources[0]!, 82.41 * 2 ** (30 / 1200));
      expect(knob(6)).toHaveAttribute('data-turn', 'loosen');
      expect(knob(6)).toHaveAttribute('data-spin', 'cw');
      expect(document.querySelector('.hs-pill')).toHaveTextContent(t('tuner.turn.loosen'));
      feed(sources[0]!, null, 8);
      feed(sources[0]!, 329.63 * 2 ** (-30 / 1200), 12);
      expect(knob(1)).toHaveAttribute('data-turn', 'tighten');
      expect(knob(1)).toHaveAttribute('data-spin', 'cw');
    });

    it('afinada: tarraxa parada com destaque Afinada!', async () => {
      const user = userEvent.setup();
      const { sources } = setup();
      await user.click(screen.getByRole('button', { name: t('tuner.start') }));
      await screen.findByText(t('tuner.rest'));
      feed(sources[0]!, 110);
      expect(knob(5)).toHaveAttribute('data-turn', 'inTune');
      expect(knob(5)).toHaveAttribute('data-spin', 'none');
      expect(knob(5)).toHaveAttribute('data-detected', 'true');
      expect(document.querySelector('.hs-pill')).toHaveTextContent(t('tuner.inTune'));
    });

    it('respeita prefers-reduced-motion: estático, mas com seta e texto', async () => {
      const original = window.matchMedia;
      window.matchMedia = ((q: string) => ({
        matches: q.includes('reduce'),
        media: q,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      })) as unknown as typeof window.matchMedia;
      try {
        const user = userEvent.setup();
        const { sources } = setup();
        await user.click(screen.getByRole('button', { name: t('tuner.start') }));
        await screen.findByText(t('tuner.rest'));
        feed(sources[0]!, 82.41 * 2 ** (-20 / 1200));
        expect(document.querySelector('.headstock')).toHaveAttribute('data-motion', 'reduced');
        expect(document.querySelector('.hs-arc')).toBeInTheDocument();
        expect(screen.getByText(t('tuner.low'))).toBeInTheDocument();
        expect(document.querySelector('.hs-pill')).toHaveTextContent(t('tuner.turn.tighten'));
      } finally {
        window.matchMedia = original;
      }
    });

    it('seleciona a corda pelo teclado (Enter) e volta ao Automático', async () => {
      const user = userEvent.setup();
      const { trackers } = setup();
      await user.click(screen.getByRole('button', { name: t('tuner.start') }));
      await screen.findByText(t('tuner.rest'));
      const spy = vi.spyOn(trackers[0]!, 'setTarget');
      const sol = screen.getByRole('button', { name: '3ª Sol' });
      sol.focus();
      await user.keyboard('{Enter}');
      expect(spy).toHaveBeenCalledWith(3);
      expect(sol).toHaveAttribute('aria-pressed', 'true');
      await user.click(screen.getByRole('button', { name: t('tuner.target.auto') }));
      expect(sol).toHaveAttribute('aria-pressed', 'false');
    });
  });

  describe('contrabaixo', () => {
    it('não mostra a dica no violão; no baixo mostra a dica fixa e 4 tarraxas (2+2)', async () => {
      const user = userEvent.setup();
      setup();
      expect(screen.queryByText(t('tuner.bass.tip'))).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: t('tuner.instrument.guitar') })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await user.click(screen.getByRole('button', { name: t('tuner.instrument.bass') }));
      expect(screen.getByText(t('tuner.bass.tip'))).toBeInTheDocument();
      expect(document.querySelectorAll('.hs-knob')).toHaveLength(4);
      expect(screen.getByRole('button', { name: '4ª Mi' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Ouvir Sol' })).toBeInTheDocument();
    });

    it('toggle da 12ª casa liga/desliga e o tom do baixo usa o instrumento', async () => {
      const user = userEvent.setup();
      const { tone } = setup();
      await user.click(screen.getByRole('button', { name: t('tuner.instrument.bass') }));
      const toggle = screen.getByRole('switch', { name: t('tuner.bass.fret12') });
      expect(toggle).toHaveAttribute('aria-checked', 'false');
      expect(screen.getByText(t('tuner.bass.fret12.off'))).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Ouvir Lá' }));
      expect(tone.playString).toHaveBeenCalledWith(3, 'bass', 'open');
      await user.click(toggle);
      expect(toggle).toHaveAttribute('aria-checked', 'true');
      await user.click(screen.getByRole('button', { name: 'Ouvir Lá' }));
      expect(tone.playString).toHaveBeenCalledWith(3, 'bass', 'twelfth');
    });

    it('afina o baixo na 12ª casa (E1 uma oitava acima = 82,41 Hz) na corda 4', async () => {
      const user = userEvent.setup();
      const { sources } = setup();
      await user.click(screen.getByRole('button', { name: t('tuner.instrument.bass') }));
      await user.click(screen.getByRole('switch', { name: t('tuner.bass.fret12') }));
      await user.click(screen.getByRole('button', { name: t('tuner.start') }));
      await screen.findByText(t('tuner.rest'));
      feed(sources[0]!, 82.41);
      expect(screen.getByText('Corda 4: Mi')).toBeInTheDocument();
      expect(screen.getByText(t('tuner.inTune'), { selector: 'p' })).toBeInTheDocument();
    });

    it('trocar de instrumento com o microfone ligado recria a fonte com a nova faixa', async () => {
      const user = userEvent.setup();
      const { sources } = setup();
      await user.click(screen.getByRole('button', { name: t('tuner.start') }));
      await screen.findByText(t('tuner.rest'));
      await user.click(screen.getByRole('button', { name: t('tuner.instrument.bass') }));
      await vi.waitFor(() => expect(sources).toHaveLength(2));
      expect(sources[0]!.stop).toHaveBeenCalled();
    });
  });
  describe('baixo de 5 e 6 cordas', () => {
    it('mostra o seletor de cordas só no baixo, com alvos acessíveis', async () => {
      const user = userEvent.setup();
      setup();
      expect(screen.queryByRole('group', { name: t('tuner.bass.count.label') })).toBeNull();
      await user.click(screen.getByRole('button', { name: t('tuner.instrument.bass') }));
      const group = screen.getByRole('group', { name: t('tuner.bass.count.label') });
      expect(group.querySelectorAll('button')).toHaveLength(3);
      expect(screen.getByRole('button', { name: t('tuner.instrument.bass4') })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
    });

    it('5 cordas: 5 tarraxas, corda 5 = Si, tom (corda solta por padrão) e persistência', async () => {
      const user = userEvent.setup();
      const { tone } = setup();
      await user.click(screen.getByRole('button', { name: t('tuner.instrument.bass') }));
      await user.click(screen.getByRole('button', { name: t('tuner.instrument.bass5') }));
      expect(document.querySelectorAll('.hs-knob')).toHaveLength(5);
      expect(screen.getByRole('button', { name: '5ª Si' })).toBeInTheDocument();
      expect(screen.getByText(t('tuner.bass.lowB'))).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Ouvir Si' }));
      expect(tone.playString).toHaveBeenCalledWith(5, 'bass5', 'open');
      expect(localStorage.getItem('cifrai.tuner.instrument')).toBe('bass5');
    });

    it('6 cordas: 6 tarraxas e a escolha volta ao alternar violão/baixo', async () => {
      const user = userEvent.setup();
      setup();
      await user.click(screen.getByRole('button', { name: t('tuner.instrument.bass') }));
      await user.click(screen.getByRole('button', { name: t('tuner.instrument.bass6') }));
      expect(document.querySelectorAll('.hs-knob')).toHaveLength(6);
      expect(screen.getByRole('button', { name: '1ª Dó' })).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: t('tuner.instrument.guitar') }));
      await user.click(screen.getByRole('button', { name: t('tuner.instrument.bass') }));
      expect(screen.getByRole('button', { name: t('tuner.instrument.bass6') })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
    });

    it('valor antigo "bass" salvo abre o baixo de 4 cordas', () => {
      localStorage.setItem('cifrai.tuner.instrument', 'bass');
      setup();
      expect(screen.getByRole('button', { name: t('tuner.instrument.bass4') })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
    });

    it('afina o Si grave (B0) na 12ª casa: 61,74 Hz na corda 5', async () => {
      const user = userEvent.setup();
      const { sources } = setup();
      await user.click(screen.getByRole('button', { name: t('tuner.instrument.bass') }));
      await user.click(screen.getByRole('button', { name: t('tuner.instrument.bass5') }));
      await user.click(screen.getByRole('switch', { name: t('tuner.bass.fret12') }));
      await user.click(screen.getByRole('button', { name: t('tuner.start') }));
      await screen.findByText(t('tuner.rest'));
      feed(sources[sources.length - 1]!, 61.74);
      expect(screen.getByText('Corda 5: Si')).toBeInTheDocument();
      expect(screen.getByText(t('tuner.inTune'), { selector: 'p' })).toBeInTheDocument();
    });
  });
});

describe('TunerScreen: referência A4 e modo diagnóstico (F3-07)', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  const openAdvanced = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByText(t('tuner.advanced.title')));
  };

  it('A4 padrão 440 (430 a 450), troca recalcula os alvos e fica salva só no aparelho', async () => {
    const user = userEvent.setup();
    const { sources, trackers } = setup();
    await user.click(screen.getByRole('button', { name: t('tuner.start') }));
    await screen.findByText(t('tuner.rest'));
    await openAdvanced(user);
    const select = screen.getByLabelText(t('tuner.a4.label'));
    expect(select).toHaveValue('440');
    expect(within(select).getAllByRole('option')).toHaveLength(21);
    expect(
      within(select).getByRole('option', { name: tp('tuner.a4.option', { hz: 430 }) }),
    ).toBeInTheDocument();
    expect(
      within(select).getByRole('option', { name: tp('tuner.a4.option', { hz: 450 }) }),
    ).toBeInTheDocument();

    // Mi grave a 432: 440 diz 31,8 cents baixo; com A4 = 432 está afinado.
    const e2At432 = 82.4069 * (432 / 440);
    feed(sources[0]!, e2At432);
    expect(screen.queryByText(t('tuner.inTune'))).not.toBeInTheDocument();
    const spy = vi.spyOn(trackers[0]!, 'setReferencePitch');
    await user.selectOptions(select, '432');
    expect(spy).toHaveBeenCalledWith(432);
    feed(sources[0]!, e2At432, 1);
    expect(screen.getByText(t('tuner.inTune'))).toBeInTheDocument();
    expect(localStorage.getItem(A4_STORAGE_KEY)).toBe('432');
    await user.click(screen.getByRole('button', { name: t('tuner.a4.reset') }));
    expect(select).toHaveValue('440');
    expect(localStorage.getItem(A4_STORAGE_KEY)).toBe('440');
  });

  it('carrega o A4 salvo ao abrir a tela e ignora valor fora de 430..450', async () => {
    localStorage.setItem(A4_STORAGE_KEY, '442');
    const user = userEvent.setup();
    const first = setup();
    await openAdvanced(user);
    expect(screen.getByLabelText(t('tuner.a4.label'))).toHaveValue('442');
    first.unmount();

    localStorage.setItem(A4_STORAGE_KEY, '900');
    setup();
    await user.click(screen.getByText(t('tuner.advanced.title')));
    expect(screen.getByLabelText(t('tuner.a4.label'))).toHaveValue('440');
  });

  it('diagnóstico começa desligado e não aparece nada até ligar', async () => {
    const user = userEvent.setup();
    setup();
    await openAdvanced(user);
    const toggle = screen.getByRole('switch', { name: t('tuner.diag.label') });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByRole('button', { name: t('tuner.diag.copy') })).not.toBeInTheDocument();
  });

  it('mostra bruta, clareza e volume e copia as últimas leituras como texto', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const { sources } = setup();
    await user.click(screen.getByRole('button', { name: t('tuner.start') }));
    await screen.findByText(t('tuner.rest'));
    await openAdvanced(user);
    await user.click(screen.getByRole('switch', { name: t('tuner.diag.label') }));
    expect(screen.getByText(t('tuner.diag.empty'))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: t('tuner.diag.copy') })).toHaveAttribute(
      'aria-disabled',
      'true',
    );

    act(() => {
      const h = sources[0]!.handlers!;
      h.onReading({ frequency: 82.41, clarity: 0.97 }, 2.1, {
        candidate: { frequency: 82.41, clarity: 0.97 },
        rms: 0.0312,
      });
      h.onReading(null, 1.9, { candidate: { frequency: 164.81, clarity: 0.62 }, rms: 0.0041 });
    });
    expect(screen.getByTestId('tuner-diag-live')).toHaveTextContent(
      'Bruta 164,81 Hz · clareza 0,62 · volume 0,0041',
    );

    await user.click(screen.getByRole('button', { name: t('tuner.diag.copy') }));
    expect(writeText).toHaveBeenCalledTimes(1);
    const text = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(text).toContain('CifrAI afinador: diagnostico v2');
    expect(text).toContain('t_s;bruta_hz;aceita_hz;clareza;rms;calc_ms;nota;corda;cents;afinada');
    expect(text).toContain('leituras: 2');
    expect(text).toMatch(/\n\d+\.\d\d;82\.41;82\.41;0\.970;0\.0312;2\.1;/);
    expect(text).toMatch(/;164\.81;;0\.620;0\.0041;1\.9;/);
    expect(text).toContain('A4: 440 Hz');
    expect(await screen.findByText(tp('tuner.diag.copied', { n: 2 }))).toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('se a área de transferência falhar, mostra o texto para copiar à mão', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('navigator', {
      ...navigator,
      clipboard: { writeText: vi.fn(() => Promise.reject(new Error('negado'))) },
    });
    Object.defineProperty(document, 'execCommand', { value: () => false, configurable: true });
    const { sources } = setup();
    await user.click(screen.getByRole('button', { name: t('tuner.start') }));
    await screen.findByText(t('tuner.rest'));
    await openAdvanced(user);
    await user.click(screen.getByRole('switch', { name: t('tuner.diag.label') }));
    act(() => {
      sources[0]!.handlers!.onReading({ frequency: 329.63, clarity: 0.99 }, 1, {
        candidate: { frequency: 329.63, clarity: 0.99 },
        rms: 0.02,
      });
    });
    await user.click(screen.getByRole('button', { name: t('tuner.diag.copy') }));
    expect(await screen.findByText(t('tuner.diag.copyFailed'))).toBeInTheDocument();
    expect(
      (screen.getByLabelText(t('tuner.diag.textLabel')) as HTMLTextAreaElement).value,
    ).toContain('329.63');
  });
});
