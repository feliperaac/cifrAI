import type { Page } from '@playwright/test';

/** Verificações a11y simples (sem axe): rótulo de campo, nome de botão, alvo ≥ 48 px e contraste AA. */
export interface A11yIssue {
  kind: 'no-label' | 'no-name' | 'small-target' | 'low-contrast' | 'overflow-x';
  detail: string;
}

export async function scanA11y(
  page: Page,
  options: { minTarget?: number } = {},
): Promise<A11yIssue[]> {
  const minTarget = options.minTarget ?? 48;
  return page.evaluate((min) => {
    const issues: { kind: string; detail: string }[] = [];
    const visible = (el: Element): boolean => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const desc = (el: Element): string =>
      `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}[${(el.textContent ?? '').trim().slice(0, 30)}]`;

    const doc = document.documentElement;
    if (doc.scrollWidth > doc.clientWidth + 1) {
      issues.push({
        kind: 'overflow-x',
        detail: `scrollWidth ${doc.scrollWidth} > ${doc.clientWidth}`,
      });
    }

    for (const el of document.querySelectorAll('input:not([type=hidden]), select, textarea')) {
      if (!visible(el)) continue;
      const input = el as HTMLInputElement;
      const labelled =
        (input.labels?.length ?? 0) > 0 ||
        el.getAttribute('aria-label') !== null ||
        el.getAttribute('aria-labelledby') !== null;
      if (!labelled) issues.push({ kind: 'no-label', detail: desc(el) });
    }
    for (const el of document.querySelectorAll('button, a[href], [role=button]')) {
      if (!visible(el)) continue;
      const name = (el.getAttribute('aria-label') ?? el.textContent ?? '').trim();
      if (name === '') issues.push({ kind: 'no-name', detail: desc(el) });
      const r = el.getBoundingClientRect();
      if (r.width <= 1 && r.height <= 1) continue; // skip-link oculto até receber foco
      const inline = getComputedStyle(el).display === 'inline' && el.tagName === 'A';
      if (!inline && (r.height < min - 0.5 || r.width < min - 0.5)) {
        issues.push({
          kind: 'small-target',
          detail: `${desc(el)} ${Math.round(r.width)}x${Math.round(r.height)}`,
        });
      }
    }

    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const rgba = (css: string): [number, number, number, number] => {
      if (!ctx) return [0, 0, 0, 1];
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = '#000';
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return [d[0] ?? 0, d[1] ?? 0, d[2] ?? 0, (d[3] ?? 255) / 255];
    };
    const lum = (c: number[]): number => {
      const f = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * f(c[0] ?? 0) + 0.7152 * f(c[1] ?? 0) + 0.0722 * f(c[2] ?? 0);
    };
    const backdrop = (el: Element): number[] => {
      let acc: number[] = [255, 255, 255];
      const chain: Element[] = [];
      for (let n: Element | null = el; n; n = n.parentElement) chain.push(n);
      for (const n of chain.reverse()) {
        const bg = rgba(getComputedStyle(n).backgroundColor);
        if (bg[3] > 0) {
          acc = [0, 1, 2].map((i) => (bg[i] ?? 0) * bg[3] + (acc[i] ?? 0) * (1 - bg[3]));
        }
      }
      return acc;
    };
    const seen = new Set<string>();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = (node.textContent ?? '').trim();
      const el = node.parentElement;
      if (text === '' || !el || !visible(el) || el.closest('[aria-hidden=true]')) continue;
      if (el.closest('.sr-only')) continue;
      const s = getComputedStyle(el);
      if (el.closest('[disabled], [aria-disabled=true]')) continue;
      const fg = rgba(s.color);
      const bg = backdrop(el);
      const fgOver = [0, 1, 2].map((i) => (fg[i] ?? 0) * fg[3] + (bg[i] ?? 0) * (1 - fg[3]));
      const l1 = lum(fgOver);
      const l2 = lum(bg);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      const size = parseFloat(s.fontSize);
      const large = size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700);
      const need = large ? 3 : 4.5;
      const key = `${s.color}|${bg.join(',')}|${size}`;
      if (ratio < need && !seen.has(key)) {
        seen.add(key);
        issues.push({ kind: 'low-contrast', detail: `${desc(el)} ${ratio.toFixed(2)} < ${need}` });
      }
    }
    return issues;
  }, minTarget) as Promise<A11yIssue[]>;
}
