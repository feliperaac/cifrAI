-- F1-26.6e (ADR-0007): leitura da trilha de auditoria pelo back-office e metricas diarias com filtro cedo.
--
-- 1) bo_audit_list (funcao, nao view). As views admin_v_* sao leituras sem sessao verificada no banco; a auditoria e o dado mais
--    sensivel da suite (quem fez o que, motivo em texto livre) e a leitura dela precisa (a) conferir a sessao do admin contra o
--    banco (int_actor_error: recusa = SESSION_INVALID + linha 'denied') e (b) ser auditada na MESMA transacao (admin.read com
--    scope 'audit_log'), sem depender de a API lembrar de chamar bo_record_read. Por isso o escopo 'audit_log' NAO entra em
--    bo_record_read (que fica intacta). Paginacao por cursor em chain_seq DESC (unico e monotono; usa uq_admin_audit_log_chain_seq).
--    A linha de auditoria da propria leitura e gravada DEPOIS da consulta: nao aparece na pagina que ela serve.
--    Nunca devolve prev_hash, row_hash, pii_salt, pii_digest, ip, user_agent nem details cru: so os campos de tela e, de details,
--    as chaves escalares 'code' (motivo da recusa) e 'scope'. reason segue NULL nas linhas expurgadas (LGPD).
-- 2) bo_metrics_daily(from, to): mesma saida de admin_v_metrics_daily, filtrando users.created_at e daily_activity.local_date
--    ANTES de agregar (a view so empurra o predicado para a lista de dias e varre as tabelas inteiras). A view fica (contrato da API
--    atual). Sem dado pessoal e sem sessao, como a view; recusa janela invalida (NULL, invertida ou > 366 dias) com SQLSTATE CA401.
--    Indices: CREATE INDEX simples. CONCURRENTLY exigiria executeInTransaction=false (arquivo proprio, sem atomicidade) e tem
--    ressalvas (indice INVALID se falhar); aqui as tabelas sao pequenas e o build leva ms. Em volume grande o SHARE lock bloquearia
--    o sync (INSERT em daily_activity) so durante o build; reavaliar se a migracao rodar com milhoes de linhas.

CREATE INDEX ix_users_created_at ON users (created_at);
-- INCLUDE permite index-only scan da agregacao (xp e lessons_completed).
CREATE INDEX ix_daily_activity_local_date ON daily_activity (local_date) INCLUDE (xp, lessons_completed);

CREATE FUNCTION bo_audit_list(p_admin_id uuid, p_session_id uuid, p_limit integer, p_before_seq bigint, p_action text,
                              p_result text, p_target uuid, p_request_id text, p_ip inet, p_ua text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_err    text;
    v_limit  integer;
    v_items  jsonb;
    v_more   boolean;
    v_cursor bigint;
BEGIN
    v_err := cifrai.int_actor_error(p_admin_id, p_session_id, false);
    v_limit := COALESCE(p_limit, 50);
    IF v_err IS NULL AND (v_limit < 1 OR v_limit > 100
                          OR (p_before_seq IS NOT NULL AND p_before_seq < 1)
                          OR (p_action IS NOT NULL AND (p_action = '' OR pg_catalog.char_length(p_action) > 64))
                          OR (p_result IS NOT NULL AND p_result NOT IN ('ok', 'denied', 'error'))) THEN
        v_err := 'INVALID_ARGUMENT';
    END IF;
    IF v_err IS NOT NULL THEN
        RETURN cifrai.int_deny(p_admin_id, 'admin.read', NULL, NULL, p_request_id, p_ip, p_ua, v_err);
    END IF;

    SELECT COALESCE(pg_catalog.jsonb_agg(
               pg_catalog.jsonb_build_object(
                   'chain_seq', p.chain_seq,
                   'occurred_at', pg_catalog.to_char(p.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                   'admin_id', p.admin_id,
                   'admin_email', p.admin_email,
                   'action', p.action,
                   'target_user_id', p.target_user_id,
                   'result', p.result,
                   'reason', p.reason,
                   'request_id', p.request_id,
                   'code', p.code,
                   'scope', p.scope)
               ORDER BY p.chain_seq DESC) FILTER (WHERE p.rn <= v_limit), '[]'::pg_catalog.jsonb),
           COALESCE(pg_catalog.max(p.rn), 0) > v_limit,
           pg_catalog.min(p.chain_seq) FILTER (WHERE p.rn <= v_limit)
      INTO v_items, v_more, v_cursor
      FROM (SELECT l.chain_seq, l.occurred_at, l.admin_id, a.email AS admin_email, l.action, l.target_user_id, l.result,
                   l.reason, l.request_id,
                   (l.details::pg_catalog.jsonb) ->> 'code' AS code,
                   (l.details::pg_catalog.jsonb) ->> 'scope' AS scope,
                   pg_catalog.row_number() OVER (ORDER BY l.chain_seq DESC) AS rn
              FROM cifrai.admin_audit_log l
              LEFT JOIN cifrai.admin_accounts a ON a.id = l.admin_id
             WHERE (p_before_seq IS NULL OR l.chain_seq < p_before_seq)
               AND (p_action IS NULL OR l.action = p_action)
               AND (p_result IS NULL OR l.result = p_result)
               AND (p_target IS NULL OR l.target_user_id = p_target)
             ORDER BY l.chain_seq DESC
             LIMIT v_limit + 1) p;

    PERFORM cifrai.int_audit_write(p_admin_id, 'admin.read', NULL, NULL, p_request_id, p_ip, p_ua, 'ok',
                                   pg_catalog.jsonb_build_object('scope', 'audit_log'));
    RETURN pg_catalog.jsonb_build_object('ok', true, 'items', v_items,
                                         'next_cursor', CASE WHEN v_more THEN v_cursor END);
END
$$;

CREATE FUNCTION bo_metrics_daily(p_from date, p_to date)
RETURNS TABLE (day date, signups bigint, active_users bigint, xp bigint, lessons_completed bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_from IS NULL OR p_to IS NULL OR p_from > p_to OR p_to - p_from > 365 THEN
        RAISE EXCEPTION 'janela de metricas invalida' USING ERRCODE = 'CA401';
    END IF;
    RETURN QUERY
    SELECT COALESCE(n.d, a.d) AS day,
           COALESCE(n.signups, 0)::bigint,
           COALESCE(a.active_users, 0)::bigint,
           COALESCE(a.xp, 0)::bigint,
           COALESCE(a.lessons_completed, 0)::bigint
      FROM (SELECT (u.created_at AT TIME ZONE 'UTC')::date AS d, pg_catalog.count(*) AS signups
              FROM cifrai.users u
             WHERE u.created_at >= p_from::timestamp AT TIME ZONE 'UTC'
               AND u.created_at < (p_to + 1)::timestamp AT TIME ZONE 'UTC'
             GROUP BY 1) n
      FULL JOIN (SELECT da.local_date AS d, pg_catalog.count(*) AS active_users, pg_catalog.sum(da.xp) AS xp,
                        pg_catalog.sum(da.lessons_completed) AS lessons_completed
                   FROM cifrai.daily_activity da
                  WHERE da.local_date BETWEEN p_from AND p_to
                  GROUP BY 1) a ON a.d = n.d
     ORDER BY 1;
END
$$;

REVOKE ALL ON FUNCTION bo_audit_list(uuid, uuid, integer, bigint, text, text, uuid, text, inet, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION bo_metrics_daily(date, date) FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'cifrai_backoffice') THEN
        GRANT EXECUTE ON FUNCTION cifrai.bo_audit_list(uuid, uuid, integer, bigint, text, text, uuid, text, inet, text) TO cifrai_backoffice;
        GRANT EXECUTE ON FUNCTION cifrai.bo_metrics_daily(date, date) TO cifrai_backoffice;
    END IF;
END
$$;
