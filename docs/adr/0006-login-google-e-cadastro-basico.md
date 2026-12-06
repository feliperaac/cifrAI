# ADR-0006: Login com Google e cadastro básico (nome, data de nascimento, e-mail)

Status: aceito (decisões do usuário em 2026-12-06: Google complementa e-mail e senha; idade mínima 13, com autorização do responsável de 13 a 17)
Data: 2026-12-06
Complementa: ADR-0004 (autenticação e sessão). Cookie `__Host-cifrai_sid`, CSRF por Origin, argon2id e sessões por token no APK continuam como estão.

## Contexto

O cadastro hoje pede só e-mail e senha. O usuário quer cadastro básico com **nome, data de nascimento e e-mail** e a opção de entrar com a conta Google. Não há verificação de e-mail no produto e a LGPD (art. 14) exige cuidado com dados de crianças e adolescentes.

## Decisões

1. **Google complementa e-mail e senha.** Conta criada pelo Google não tem senha (`password_hash` nulo, `google_sub` preenchido); o login por senha já a trata como credencial inválida.
2. **Fluxo ID token (Google Identity Services).** O navegador obtém um ID token e o envia à API. Sem Client Secret e sem redirect. A API valida: assinatura RS256 contra as chaves públicas do Google (JWKS, em cache), `iss` (`https://accounts.google.com` ou `accounts.google.com`), `aud` = `GOOGLE_CLIENT_ID`, `exp`, e `email_verified = true`. Biblioteca: `jose` (pequena, sem dependências, mantida). Chave do Google rotacionada: a biblioteca refaz a busca.
3. **Sem vínculo automático por e-mail.** Se o e-mail do Google já existe numa conta com senha, a API responde 409 `EMAIL_TAKEN`. Como não verificamos e-mail, vincular automaticamente permitiria que alguém que cadastrou o e-mail de outra pessoa com senha herdasse o acesso dela depois. Vincular fica para uma tela de conta autenticada (fora do escopo).
4. **Conta só é criada depois de completar o cadastro.** O Google não envia a data de nascimento. Se o `google_sub` é novo, `POST /v1/auth/google` responde `status: 'signup_required'` com um `signupToken` (HMAC com `SESSION_SECRET`, validade de 10 minutos, carrega `sub`, e-mail e nome) e **nada é gravado**. `POST /v1/auth/google/complete` recebe o token, a data de nascimento, o nome e a autorização do responsável, e só então cria usuário e sessão.
5. **Idade.** Mínima 13 anos, calculada no servidor pela data de nascimento (função pura em `packages/shared`, testada, com 29/02 e virada de aniversário). Menor de 13: 403 `AGE_NOT_ALLOWED`, **nada gravado** (nem a data). De 13 a 17: exige `guardianConsent: true` (declaração de que o responsável legal autorizou), gravada em `users.guardian_consent_at` (timestamptz); sem ela, 422 `GUARDIAN_CONSENT_REQUIRED`. Maior de 18: sem consentimento. A declaração é autodeclarada: não há verificação do responsável no MVP (limitação registrada, e o texto de privacidade da F5-06 deve dizer isso).
6. **Cadastro por e-mail** passa a exigir `birthDate` e a mesma regra de idade e consentimento. O nome continua opcional no e-mail e senha (vem do Google quando houver).
7. **Minimização.** `birth_date` não sai em nenhuma resposta (`AuthUser` não o inclui); não entra em logs; é apagado junto com a conta (cascata existente). Nenhum outro dado do Google é guardado além de `sub`, e-mail e nome.
8. **Configuração em tempo de execução.** `GOOGLE_CLIENT_ID` (opcional) na API. `GET /v1/auth/providers` devolve `{ google: { clientId } | null }`, para o front não precisar de variável de build (a imagem é construída uma vez). Sem `GOOGLE_CLIENT_ID`, as rotas do Google respondem 503 `GOOGLE_NOT_CONFIGURED` e o front esconde o botão.
9. **Proteções.** Limite de tentativas por IP nas rotas novas (mesmo mecanismo do login); CSRF por Origin como nas outras rotas de autenticação; o ID token e o `signupToken` nunca vão a logs; erro do Google nunca ecoa o corpo do token. CSP do front passa a permitir `https://accounts.google.com/gsi/` (script, frame, conexão) e estilos do botão, e nada além disso.

## Contrato

`packages/shared/src/auth.ts`:

- `MIN_AGE = 13`, `ADULT_AGE = 18`, `BirthDateSchema` (`YYYY-MM-DD`, não futura, a partir de 1900-01-01), `ageOn(birthDate, today)`.
- `RegisterRequest` ganha `birthDate` (obrigatório) e `guardianConsent` (boolean, padrão `false`).
- `GoogleLoginRequest { credential, timezone, delivery }`; `GoogleCompleteRequest { signupToken, birthDate, displayName?, guardianConsent, timezone, delivery }`.
- Resposta do Google: união discriminada por `status`: `authenticated` (mesmos campos de `AuthSessionResponse`) ou `signup_required` (`signupToken`, `profile: { email, displayName | null }`).
- Novos códigos de erro: `AGE_NOT_ALLOWED` (403), `GUARDIAN_CONSENT_REQUIRED` (422), `GOOGLE_TOKEN_INVALID` (401), `SIGNUP_TOKEN_INVALID` (401), `GOOGLE_NOT_CONFIGURED` (503); `EMAIL_TAKEN` (409) é reutilizado.

Banco: migração `V011` adiciona `users.guardian_consent_at timestamptz NULL`.

## Consequências

+ Entrada sem senha para quem prefere; cadastro com os dados pedidos; nada é gravado para menor de 13; sem Client Secret para proteger.
- Declaração do responsável não é verificada; sem vínculo de contas (quem já tem conta com senha e e-mail do Google precisa entrar com a senha); mais uma dependência (`jose`); CSP do front fica menos restrita por causa do script do Google.

## Aceite

Testes de integração (Postgres real) para: login Google de conta existente, `signup_required` sem gravar, `complete` com 13 anos sem consentimento (422), com consentimento (201), com 12 anos (403 e nenhum `users` novo), e-mail já usado por conta com senha (409), `aud` errado, token expirado, `email_verified=false`, `signupToken` adulterado e expirado; cadastro por e-mail com data inválida e menor de idade. Prova manual no navegador com o Client ID real.
