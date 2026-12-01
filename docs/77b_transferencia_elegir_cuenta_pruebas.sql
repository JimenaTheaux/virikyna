-- =====================================================================================
-- docs/77b — Pruebas de docs/77 (transferencia: elegir Mercado Pago o Galicia)
-- =====================================================================================
-- SOLO en la restauración local (restaurar-prueba.ps1, :54329) con docs/77 ya corrida.
-- NUNCA en producción (prueba sobre datos reales; todo termina en ROLLBACK igual).
--
--   psql -h localhost -p 54329 -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -f docs/77b_transferencia_elegir_cuenta_pruebas.sql
--
-- Cada caso imprime "OK Tnn …". Si algo falla corta con "FALLA Tnn …".
-- =====================================================================================
\set ON_ERROR_STOP 1
BEGIN;

CREATE FUNCTION pg_temp.como(p_nombre TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE v UUID;
BEGIN
  SELECT id INTO STRICT v FROM perfiles WHERE nombre = p_nombre AND activo;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v, 'role', 'authenticated')::text, true);
END $$;

CREATE FUNCTION pg_temp.chk(p_ok BOOLEAN, p_msg TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  IF p_ok IS NOT TRUE THEN RAISE EXCEPTION 'FALLA %', p_msg; END IF;
  RAISE NOTICE 'OK %', p_msg;
END $$;

CREATE FUNCTION pg_temp.falla(p_sql TEXT, p_texto TEXT, p_msg TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN others THEN
    IF position(lower(p_texto) IN lower(SQLERRM)) > 0 THEN
      RAISE NOTICE 'OK % (rechazado: %)', p_msg, SQLERRM;
      RETURN;
    END IF;
    RAISE EXCEPTION 'FALLA % — error distinto: %', p_msg, SQLERRM;
  END;
  RAISE EXCEPTION 'FALLA % — no dio error', p_msg;
END $$;

CREATE FUNCTION pg_temp.saldo(p TEXT) RETURNS NUMERIC LANGUAGE sql AS
  $$ SELECT saldo_actual FROM cuentas_saldo WHERE nombre = p $$;

DO $$
DECLARE
  c_mp UUID; c_ga UUID; c_ef UUID;
  mp0 NUMERIC; ga0 NUMERIC; ef0 NUMERIC;
  v_prov UUID; v_cli UUID;
  v_eg UUID; v_eg2 UUID;
  r JSONB; v_pago UUID; v_cobro UUID; v_aud UUID;
  v_cuentas UUID[];
BEGIN
  SELECT id INTO STRICT c_mp FROM cuentas WHERE nombre = 'Mercado Pago';
  SELECT id INTO STRICT c_ga FROM cuentas WHERE nombre = 'Galicia';
  SELECT id INTO STRICT c_ef FROM cuentas WHERE nombre = 'Efectivo';
  SELECT id INTO STRICT v_prov FROM proveedores p WHERE NOT es_proveedor_interno(p.id) ORDER BY razon_social LIMIT 1;
  SELECT id INTO STRICT v_cli FROM clientes_saldo WHERE saldo_cobrable > 1000 ORDER BY saldo_cobrable DESC LIMIT 1;
  PERFORM pg_temp.como('Alicia');
  mp0 := pg_temp.saldo('Mercado Pago'); ga0 := pg_temp.saldo('Galicia'); ef0 := pg_temp.saldo('Efectivo');

  -- ── Egreso general ──
  v_eg := registrar_egreso_general('servicio', 1000, 'Prueba docs77 Galicia', 'transferencia', 'general', NULL, CURRENT_DATE, c_ga);
  PERFORM pg_temp.chk(pg_temp.saldo('Galicia') = ga0 - 1000 AND pg_temp.saldo('Mercado Pago') = mp0,
    'T01 egreso por transferencia desde Galicia baja Galicia y no Mercado Pago');
  PERFORM pg_temp.chk((SELECT cuenta_id FROM egresos WHERE id = v_eg) = c_ga, 'T02 el egreso guarda la cuenta');

  v_eg2 := registrar_egreso_general('servicio', 200, 'Prueba docs77 sin cuenta', 'transferencia', 'general', NULL, CURRENT_DATE);
  PERFORM pg_temp.chk(pg_temp.saldo('Mercado Pago') = mp0 - 200 AND (SELECT cuenta_id FROM egresos WHERE id = v_eg2) = c_mp,
    'T03 sin cuenta (7 parámetros, apps viejas) sigue yendo a Mercado Pago');

  PERFORM pg_temp.falla(format($q$SELECT registrar_egreso_general('servicio', 10, 'x', 'efectivo', 'general', NULL, CURRENT_DATE, %L)$q$, c_ga),
    'solo una transferencia', 'T04 efectivo con cuenta se rechaza');
  PERFORM pg_temp.falla(format($q$SELECT registrar_egreso_general('servicio', 10, 'x', 'transferencia', 'general', NULL, CURRENT_DATE, %L)$q$, c_ef),
    'no va por la cuenta efectivo', 'T05 transferencia a Efectivo se rechaza');
  PERFORM pg_temp.falla($q$SELECT registrar_egreso_general('servicio', 10, 'x', 'transferencia', 'general', NULL, CURRENT_DATE, gen_random_uuid())$q$,
    'no existe', 'T06 cuenta inexistente se rechaza');
  PERFORM pg_temp.chk(
    (SELECT count(*) FROM pg_proc WHERE proname = 'registrar_egreso_general') = 2,
    'T07 quedan las versiones de 6 y 8 parámetros (sin ambigüedad con la de 7)');

  -- Reversión del egreso (Historial)
  SELECT a.id INTO STRICT v_aud FROM auditoria a WHERE a.tabla_afectada = 'egresos' AND a.accion = 'alta' AND a.registro_id = v_eg;
  PERFORM revertir_movimiento(v_aud);
  PERFORM pg_temp.chk(pg_temp.saldo('Galicia') = ga0 AND (SELECT cuenta_id FROM egresos WHERE revierte_egreso_id = v_eg) = c_ga,
    'T08 revertir el egreso devuelve la plata a Galicia y la reversión muestra la cuenta');

  -- ── Pago a proveedor, varios medios ──
  mp0 := pg_temp.saldo('Mercado Pago'); ga0 := pg_temp.saldo('Galicia'); ef0 := pg_temp.saldo('Efectivo');
  r := registrar_pago_proveedor_v3(v_prov,
    jsonb_build_array(
      jsonb_build_object('medio', 'transferencia', 'monto', 100, 'cuenta_id', c_ga),
      jsonb_build_object('medio', 'transferencia', 'monto', 50, 'cuenta_id', c_mp),
      jsonb_build_object('medio', 'efectivo', 'monto', 30)),
    NULL, NULL, 'general', NULL, CURRENT_DATE, 'prueba docs77', 180, 0);
  v_pago := (r->>'pago_id')::uuid;
  PERFORM pg_temp.chk(pg_temp.saldo('Galicia') = ga0 - 100 AND pg_temp.saldo('Mercado Pago') = mp0 - 50 AND pg_temp.saldo('Efectivo') = ef0 - 30,
    'T10 pago con Galicia 100 + MP 50 + efectivo 30: cada card baja lo suyo');
  SELECT array_agg(cuenta_id ORDER BY orden) INTO v_cuentas FROM pagos_proveedor_medios WHERE pago_proveedor_id = v_pago;
  PERFORM pg_temp.chk(v_cuentas[1] = c_ga AND v_cuentas[2] = c_mp AND v_cuentas[3] IS NULL, 'T11 los medios guardan su cuenta');
  PERFORM pg_temp.chk(
    (SELECT count(*) FROM egresos WHERE pago_proveedor_id = v_pago AND cuenta_id = c_ga AND descripcion LIKE '%transferencia Galicia%') = 1,
    'T12 el egreso del medio dice y guarda la cuenta');

  SELECT a.id INTO STRICT v_aud FROM auditoria a WHERE a.tabla_afectada = 'pagos_proveedor' AND a.accion = 'alta' AND a.registro_id = v_pago;
  PERFORM revertir_movimiento(v_aud);
  PERFORM pg_temp.chk(pg_temp.saldo('Galicia') = ga0 AND pg_temp.saldo('Mercado Pago') = mp0 AND pg_temp.saldo('Efectivo') = ef0,
    'T13 revertir el pago devuelve cada cuenta a su saldo');
  PERFORM pg_temp.chk(
    (SELECT count(*) FROM pagos_proveedor_medios m JOIN pagos_proveedor p ON p.id = m.pago_proveedor_id
     WHERE p.revierte_pago_proveedor_id = v_pago AND m.cuenta_id = c_ga) = 1
    AND (SELECT count(*) FROM egresos e WHERE e.revierte_egreso_id IN (SELECT id FROM egresos WHERE pago_proveedor_id = v_pago) AND e.cuenta_id = c_ga) = 1,
    'T14 la reversión copia la cuenta en medios y egresos');

  -- Local (turno) sin cuenta: como siempre, Mercado Pago
  mp0 := pg_temp.saldo('Mercado Pago'); ga0 := pg_temp.saldo('Galicia');
  r := registrar_pago_proveedor_v3(v_prov, jsonb_build_array(jsonb_build_object('medio', 'transferencia', 'monto', 70)),
    NULL, NULL, 'turno', NULL, CURRENT_DATE, 'prueba docs77 local', 70, 0);
  PERFORM pg_temp.chk(pg_temp.saldo('Mercado Pago') = mp0 - 70 AND pg_temp.saldo('Galicia') = ga0,
    'T15 transferencia de Local sin cuenta sigue saliendo de Mercado Pago');

  PERFORM pg_temp.falla(format($q$SELECT registrar_pago_proveedor_v3(%L, jsonb_build_array(jsonb_build_object('medio','cheque','monto',10,'numero','1','fecha_pago',CURRENT_DATE,'cuenta_id',%L)), NULL, NULL, 'general', NULL, CURRENT_DATE, NULL, 10, 0)$q$, v_prov, c_ga),
    'solo una transferencia', 'T16 cheque con cuenta se rechaza');
  PERFORM pg_temp.falla(format($q$SELECT registrar_pago_proveedor_v3(%L, jsonb_build_array(jsonb_build_object('medio','transferencia','monto',10,'cuenta_id',%L)), NULL, NULL, 'general', NULL, CURRENT_DATE, NULL, 10, 0)$q$, v_prov, c_ef),
    'no va por la cuenta efectivo', 'T17 pago por transferencia a Efectivo se rechaza');

  -- v4 (compensación / liquidar sueldo delegan acá): la cuenta pasa intacta
  ga0 := pg_temp.saldo('Galicia');
  r := registrar_pago_proveedor_v4(v_prov, jsonb_build_array(jsonb_build_object('medio', 'transferencia', 'monto', 40, 'cuenta_id', c_ga)),
    NULL, NULL, 'general', NULL, CURRENT_DATE, 'prueba docs77 v4', 40, 0, NULL);
  PERFORM pg_temp.chk(pg_temp.saldo('Galicia') = ga0 - 40, 'T18 v4 respeta la cuenta elegida');

  -- ── Cobro a cliente desde Gestión ──
  mp0 := pg_temp.saldo('Mercado Pago'); ga0 := pg_temp.saldo('Galicia');
  r := registrar_cobro_cliente(v_cli, jsonb_build_array(
      jsonb_build_object('forma_pago', 'transferencia', 'monto', 300, 'cuenta_id', c_ga),
      jsonb_build_object('forma_pago', 'transferencia', 'monto', 200)),
    NULL, 'general', CURRENT_DATE, 'prueba docs77', 500, 0);
  v_cobro := (r->>'pago_id')::uuid;
  PERFORM pg_temp.chk(pg_temp.saldo('Galicia') = ga0 + 300 AND pg_temp.saldo('Mercado Pago') = mp0 + 200,
    'T20 cobro: 300 entran a Galicia y 200 (sin cuenta) a Mercado Pago');
  SELECT array_agg(cuenta_id ORDER BY orden) INTO v_cuentas FROM pagos_cliente_medios WHERE pago_cliente_id = v_cobro;
  PERFORM pg_temp.chk(v_cuentas[1] = c_ga AND v_cuentas[2] = c_mp, 'T21 los medios del cobro guardan su cuenta');

  SELECT a.id INTO STRICT v_aud FROM auditoria a WHERE a.tabla_afectada = 'pagos_cliente' AND a.accion = 'alta' AND a.registro_id = v_cobro;
  PERFORM revertir_movimiento(v_aud);
  PERFORM pg_temp.chk(pg_temp.saldo('Galicia') = ga0 AND pg_temp.saldo('Mercado Pago') = mp0,
    'T22 revertir el cobro devuelve cada cuenta a su saldo');

  PERFORM pg_temp.falla(format($q$SELECT registrar_cobro_cliente(%L, jsonb_build_array(jsonb_build_object('forma_pago','qr','monto',10,'cuenta_id',%L)), NULL, 'general', CURRENT_DATE, NULL, 10, 0)$q$, v_cli, c_mp),
    'solo una transferencia', 'T23 QR con cuenta se rechaza');

  RAISE NOTICE 'TODO OK';
END $$;

ROLLBACK;
