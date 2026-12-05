/**
 * Pede armazenamento persistente (`navigator.storage.persist()`), de forma discreta: sem tela nem
 * diálogo próprio. Chamado depois do primeiro evento gravado (há um gesto do usuário e motivo claro),
 * uma vez por sessão. Devolve `null` quando a API não existe (WebView antigo, Safari sem suporte).
 */
export async function requestPersistentStorage(
  storage: Pick<StorageManager, 'persist' | 'persisted'> | undefined = globalThis.navigator
    ?.storage,
): Promise<boolean | null> {
  if (storage === undefined || typeof storage.persist !== 'function') return null;
  try {
    if (typeof storage.persisted === 'function' && (await storage.persisted())) return true;
    return await storage.persist();
  } catch {
    return null;
  }
}
