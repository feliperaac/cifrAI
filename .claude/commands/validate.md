---
description: Roda os gates da tarefa e registra evidência no validation_log
---
Acione o subagente `qa-validator` para a tarefa atual: `pnpm validate` (e `--db`/`--stack` se a mudança tocar banco, API ou infra) mais os testes específicos. Registre o resultado real (comando e saída filtrada) no `validation_log.md` com o próximo VL livre. Em falha, devolva causa provável e saída filtrada, nunca o log inteiro.
