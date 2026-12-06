# Checklist de review (CifrAI)

- [ ] Sem segredo no diff (`.env`, `.mcp.json`, senhas dos papéis, chaves); `.env.example` atualizado se criou variável
- [ ] Dependência nova justificada no log (tamanho, licença, manutenção); imagens e pacotes com versão fixa
- [ ] SQL só com `$n`, sem `SELECT *`; constraints nomeadas; migração nova compatível com a API anterior e a aplicada em prod intocada
- [ ] A app usa `cifrai_app`, nunca superusuário; produção intocada ou somente leitura
- [ ] Validação na borda com Zod; erros no formato `{ error: { code, message } }`
- [ ] Strings de UI no catálogo (pt-BR); IDs de conteúdo estáveis; sem letra protegida
- [ ] UI testada em 360×640, foco visível, `aria-*`, alvos de toque ≥ 48 px
- [ ] Testes cobrem a mudança (bug corrigido ganha teste que o reproduz); gates passaram
- [ ] Reversível (rollback) e ADR criado se mudou a tabela de arquitetura
- [ ] Mudança pequena e coesa; `task_state.md` e `validation_log.md` atualizados
