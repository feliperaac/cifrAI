/* global document, localStorage */
// Aplica o tema salvo antes da primeira pintura (evita piscar). Arquivo próprio, e não inline,
// para a CSP do container web poder dispensar 'unsafe-inline' em script-src.
(() => {
  try {
    const mode = localStorage.getItem('cifrai.theme');
    if (mode === 'light' || mode === 'dark') document.documentElement.dataset.theme = mode;
  } catch {
    // Armazenamento bloqueado: segue o tema do sistema.
  }
})();
