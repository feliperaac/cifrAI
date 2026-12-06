-- Autorizacao do responsavel legal (ADR-0006): instante da declaracao, para contas de 13 a 17 anos.
-- NULL = nao se aplica (maior de idade) ou conta anterior ao recurso. Autodeclarada, sem verificacao no MVP.
-- Coluna nova e nula: compativel com a versao anterior da API (expandir -> migrar -> contrair).
ALTER TABLE users ADD COLUMN guardian_consent_at timestamptz NULL;
