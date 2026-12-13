# Operadores, terceiros e transferência internacional (LGPD arts. 33 a 36 e 39)

> VL-0098 (2026-12-13). **[DECISÃO]** = depende do controlador/jurídico.

| Terceiro | Papel | O que recebe | Onde | Base para a transferência | Observação |
|---|---|---|---|---|---|
| **Cloudflare** (túnel e Access) | Operador | **Todo o tráfego HTTP do app em claro na borda**: o túnel termina o TLS na Cloudflare, então ela vê e-mail, senha no corpo do login, cookies de sessão, progresso; IP e user agent de todo visitante; no Access, e-mail de quem acessa o admin | Rede global (EUA e outros) | Cláusulas contratuais padrão/DPA da Cloudflare (art. 33, II, "b") **[DECISÃO]**: aceitar o DPA da conta e registrar a versão; a Resolução CD/ANPD nº 19/2024 trata das cláusulas-padrão da ANPD (verificar adequação com jurídico) | Sem cache de resposta autenticada: API manda `no-store` no admin; conferir regra de cache do app na Cloudflare |
| **Google** (Google Identity Services) | Terceiro/controlador independente do login dele | Quando o usuário clica em "Entrar com Google": o script `accounts.google.com/gsi/client` é carregado (IP, UA, cookies do Google); o app recebe `sub`, e-mail e nome | EUA | O titular escolhe o login com Google (art. 33, VIII/IX) e a política informa **[DECISÃO]** | Script só é carregado sob demanda (`apps/web/src/account/gis.ts`); sem analytics, fontes ou CDN do Google no app |
| **GitHub (GHCR e Actions)** | Fornecedor de infraestrutura | Código e imagens de container; **nenhum dado de usuário** | EUA | Não há dado pessoal de titular | Repositório público: nunca versionar dumps, `.env` ou logs (varredura VL-0098: limpo) |
| Destino offsite do backup | Operador | Dump completo, **cifrado com `age`** (a chave privada fica fora da VM) | **[DECISÃO]** | Se fora do Brasil, art. 33 | Cifra reduz o risco, mas ainda é tratamento; registrar o provedor |
| Provedor da VM | Operador (infra) | Disco com o banco (sem cifra em repouso declarada) | **[DECISÃO]** | — | Avaliar cifra de disco da VM |

## Lacunas
1. Contratos/DPA aceitos não estão registrados em lugar nenhum.
2. A política de privacidade ainda não existe no app (rascunho em `politica-de-privacidade-rascunho.md`).
3. Como a Cloudflare termina o TLS, o "canal cifrado ponta a ponta" vai do navegador à Cloudflare e da Cloudflare à VM (túnel). Declarar isso na política.
