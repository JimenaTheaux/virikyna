-- =====================================================================================
-- docs/82b — Pruebas de docs/82 (revertir un retiro de caja). No deja nada: todo corre dentro de
-- una transacción que termina en RAISE 'RESULTADO: …' (aborta sí o sí).
-- Antes de aplicar: PARTE A de docs/82 sin BEGIN/COMMIT + este bloque (runner en el scratchpad).
-- Después de aplicar: este archivo solo.
-- Usa fechas de 2030 para no cruzarse con cierres reales.
-- =====================================================================================
BEGIN;
DO $pruebas$
DECLARE
  c_admin  uuid := (SELECT id FROM perfiles WHERE rol = 'admin' AND activo ORDER BY created_at LIMIT 1);
  c_cajero uuid := (SELECT id FROM perfiles WHERE activo AND rol <> 'admin' ORDER BY created_at LIMIT 1);
  v_ret uuid; v_mov uuid; v_aud uuid; v_rev_aud uuid; v_n int; v_err text;
  v_ok text[] := '{}';
BEGIN
  PERFORM set_config('request.jwt.claims', json_build_object('sub', c_admin, 'role', 'authenticated')::text, true);

  -- T1. Retiro sin Z → revertir desde Historial lo borra de la caja, audita la baja y Efectivo queda en 0.
  v_ret := registrar_retiro_caja(1234, c_admin, c_cajero, '2030-01-01');
  SELECT movimiento_cuenta_id INTO v_mov FROM retiros_caja WHERE id = v_ret;
  SELECT id INTO v_aud FROM auditoria WHERE tabla_afectada = 'movimientos_cuenta' AND registro_id = v_mov AND accion = 'alta';
  PERFORM revertir_movimiento(v_aud);
  IF EXISTS (SELECT 1 FROM retiros_caja WHERE id = v_ret) THEN RAISE EXCEPTION 'T1: el retiro sigue'; END IF;
  IF (SELECT COALESCE(sum(monto), 0) FROM retiros_caja WHERE fecha = '2030-01-01') <> 0 THEN RAISE EXCEPTION 'T1: suma de retiros'; END IF;
  IF (SELECT sum(monto) FROM movimientos_cuenta WHERE id = v_mov OR revierte_movimiento_id = v_mov) <> 0 THEN RAISE EXCEPTION 'T1: Efectivo'; END IF;
  IF NOT EXISTS (SELECT 1 FROM auditoria WHERE tabla_afectada = 'retiros_caja' AND registro_id = v_ret AND accion = 'eliminacion' AND usuario_id = c_admin) THEN
    RAISE EXCEPTION 'T1: sin auditoría de la baja';
  END IF;
  v_ok := v_ok || 'T1'::text;

  -- T2. Revertir la reversión de un retiro: frena.
  SELECT a.id INTO v_rev_aud FROM auditoria a JOIN movimientos_cuenta m ON m.id = a.registro_id
  WHERE a.tabla_afectada = 'movimientos_cuenta' AND a.accion = 'alta' AND m.revierte_movimiento_id = v_mov;
  BEGIN
    PERFORM revertir_movimiento(v_rev_aud);
    RAISE EXCEPTION 'T2: no frenó';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    IF v_err NOT LIKE 'Esto ya es la correcci%' THEN RAISE EXCEPTION 'T2: %', v_err; END IF;
  END;
  v_ok := v_ok || 'T2'::text;

  -- T3. Retiro con Cierre Z posterior del mismo día: frena y no toca nada.
  v_ret := registrar_retiro_caja(500, c_admin, c_cajero, '2030-01-02');
  SELECT movimiento_cuenta_id INTO v_mov FROM retiros_caja WHERE id = v_ret;
  INSERT INTO cierres_caja
  SELECT (jsonb_populate_record(NULL::cierres_caja, to_jsonb(c) || jsonb_build_object(
           'id', gen_random_uuid(), 'turno_fecha', '2030-01-02', 'created_at', now() + interval '1 second', 'apertura_id', NULL))).*
  FROM cierres_caja c WHERE c.tipo = 'z' LIMIT 1;
  SELECT id INTO v_aud FROM auditoria WHERE tabla_afectada = 'movimientos_cuenta' AND registro_id = v_mov AND accion = 'alta';
  BEGIN
    PERFORM revertir_movimiento(v_aud);
    RAISE EXCEPTION 'T3: no frenó';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    IF v_err NOT LIKE 'Ese retiro ya entró en el Cierre Z del 02/01/2030%' THEN RAISE EXCEPTION 'T3: %', v_err; END IF;
  END;
  IF NOT EXISTS (SELECT 1 FROM retiros_caja WHERE id = v_ret) THEN RAISE EXCEPTION 'T3: borró el retiro'; END IF;
  IF EXISTS (SELECT 1 FROM movimientos_cuenta WHERE revierte_movimiento_id = v_mov) THEN RAISE EXCEPTION 'T3: revirtió Efectivo'; END IF;
  v_ok := v_ok || 'T3'::text;

  -- T4. eliminar_movimiento_cuenta de un retiro sin Z: también lo saca de la caja.
  v_ret := registrar_retiro_caja(700, c_admin, c_cajero, '2030-01-03');
  SELECT movimiento_cuenta_id INTO v_mov FROM retiros_caja WHERE id = v_ret;
  PERFORM eliminar_movimiento_cuenta(v_mov, 'prueba');
  IF EXISTS (SELECT 1 FROM retiros_caja WHERE id = v_ret) THEN RAISE EXCEPTION 'T4: el retiro sigue'; END IF;
  v_ok := v_ok || 'T4'::text;

  -- T5. editar_movimiento_cuenta de un retiro: frena.
  v_ret := registrar_retiro_caja(800, c_admin, c_cajero, '2030-01-04');
  SELECT movimiento_cuenta_id INTO v_mov FROM retiros_caja WHERE id = v_ret;
  BEGIN
    PERFORM editar_movimiento_cuenta(v_mov, 900, NULL, 'prueba');
    RAISE EXCEPTION 'T5: no frenó';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    IF v_err NOT LIKE 'Un retiro de caja no se edita%' THEN RAISE EXCEPTION 'T5: %', v_err; END IF;
  END;
  v_ok := v_ok || 'T5'::text;

  -- T6. Un movimiento que no es retiro se revierte igual que antes.
  INSERT INTO movimientos_cuenta (cuenta_id, tipo, monto, descripcion, usuario_id)
  VALUES ((SELECT id FROM cuentas WHERE nombre = 'Efectivo'), 'ingreso_manual', 321, 'prueba docs/82b', c_admin)
  RETURNING id INTO v_mov;
  SELECT id INTO v_aud FROM auditoria WHERE tabla_afectada = 'movimientos_cuenta' AND registro_id = v_mov AND accion = 'alta';
  PERFORM revertir_movimiento(v_aud);
  IF (SELECT sum(monto) FROM movimientos_cuenta WHERE id = v_mov OR revierte_movimiento_id = v_mov) <> 0 THEN RAISE EXCEPTION 'T6'; END IF;
  v_ok := v_ok || 'T6'::text;

  -- T7. Las apps no pueden llamar a la función interna.
  IF has_function_privilege('authenticated', 'public.anular_retiro_de_movimiento(jsonb, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'T7: authenticated puede ejecutarla';
  END IF;
  v_ok := v_ok || 'T7'::text;

  RAISE EXCEPTION 'RESULTADO: OK %', array_to_string(v_ok, ' ');
END;
$pruebas$;
