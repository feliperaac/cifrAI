/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

interface ImportMetaEnv {
  readonly VITE_ENABLE_SW?: string;
  readonly VITE_CONTENT_VERSION?: string;
  /** Só em DEV: '1' troca o currículo real pelas unidades de fixture (u97..u99). */
  readonly VITE_DEV_FIXTURES?: string;
  /** Base da API do painel admin (padrão `/admin-api`). */
  readonly VITE_ADMIN_API_BASE?: string;
}
