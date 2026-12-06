-- Large objects: a app nao usa. Por padrao qualquer papel pode criar LO (EXECUTE para PUBLIC) e eles escapam do
-- controle de GRANT por tabela e ficam fora de --no-large-objects. lo_import/lo_export (servidor) ja sao so de superusuario.
-- As funcoes pertencem ao superusuario de bootstrap (cifrai_admin), por isso so ele pode revogar: nao cabe em migracao Flyway
-- (cifrai_mig nao e dono). Idempotente. pg_proc e por banco: aplicar em cada banco (cifrai, template1 e restaurados).
REVOKE EXECUTE ON FUNCTION pg_catalog.lo_create(oid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION pg_catalog.lo_creat(integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION pg_catalog.lo_from_bytea(oid, bytea) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION pg_catalog.lo_put(oid, bigint, bytea) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION pg_catalog.lo_import(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION pg_catalog.lo_import(text, oid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION pg_catalog.lo_export(oid, text) FROM PUBLIC;
