-- =====================================================================================
-- docs/76b — Pruebas de docs/76 (compensación + sueldos)
-- =====================================================================================
-- SOLO en la restauración local (restaurar-prueba.ps1, :54329) con docs/76 ya corrida.
-- NUNCA en producción: aunque termina en ROLLBACK, prueba sobre los datos reales de Alicia,
-- Ana Julia y KOGAN, y una corrida a medias en prod no tiene por qué dejar todo limpio.
--
--   psql -h localhost -p 54329 -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -f docs/76b_compensacion_y_sueldos_pruebas.sql
--
-- Cada caso imprime "OK Tnn …". Si algo falla corta con "FALLA Tnn …". Todo termina en ROLLBACK.
-- Datos del backup del 2026-12-01: Alicia debe 63.000 (venta 992, interna pendiente), Ana Julia
-- 106.500 (661 = 80.500 y 667 = 26.000), KOGAN cliente 17.500 y proveedor 100.000.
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

-- Ejecuta p_sql y exige que falle con un mensaje que contenga p_texto.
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

CREATE FUNCTION pg_temp.saldo_cli(p TEXT) RETURNS NUMERIC LANGUAGE sql AS
  $$ SELECT saldo_actual FROM clientes_saldo WHERE razon_social = p $$;
CREATE FUNCTION pg_temp.saldo_prov(p UUID) RETURNS NUMERIC LANGUAGE sql AS
  $$ SELECT saldo_actual FROM proveedores_saldo WHERE id = p $$;
CREATE FUNCTION pg_temp.saldo_cuenta(p TEXT) RETURNS NUMERIC LANGUAGE sql AS
  $$ SELECT saldo_actual FROM cuentas_saldo WHERE nombre = p $$;

DO $$
DECLARE
  c_alicia UUID; c_ana UUID; c_kogan UUID;
  p_alicia UUID; p_ana UUID; p_kogan UUID;
  v992 UUID; v661 UUID; v667 UUID;
  r JSONB; r2 JSONB;
  v_comp UUID; v_fac UUID; v_pago UUID; v_aud UUID; v_apl UUID;
  v_mp0 NUMERIC; v_ef0 NUMERIC; v_ga0 NUMERIC;
  v_mov0 BIGINT; v_egr0 BIGINT;
  v_n NUMERIC; v_t TEXT; v_b BOOLEAN;
BEGIN
  SELECT id INTO STRICT c_alicia FROM clientes WHERE razon_social = 'GRION ALICIA';
  SELECT id INTO STRICT c_ana FROM clientes WHERE razon_social = 'LOPEZ ANA JULIA';
  SELECT id INTO STRICT c_kogan FROM clientes WHERE razon_social = 'KOGAN NATALIA';
  SELECT id INTO STRICT p_kogan FROM proveedores WHERE razon_social ILIKE 'KOGAN NATALIA%';
  SELECT id INTO STRICT v992 FROM ventas WHERE numero = 992;
  SELECT id INTO STRICT v661 FROM ventas WHERE numero = 661;
  SELECT id INTO STRICT v667 FROM ventas WHERE numero = 667;
  v_mp0 := pg_temp.saldo_cuenta('Mercado Pago');
  v_ef0 := pg_temp.saldo_cuenta('Efectivo');
  v_ga0 := pg_temp.saldo_cuenta('Galicia');

  -- ── T01 clientes_saldo: con los datos de hoy da lo mismo que antes ──
  PERFORM pg_temp.chk(pg_temp.saldo_cli('GRION ALICIA') = 63000
                  AND pg_temp.saldo_cli('LOPEZ ANA JULIA') = 106500
                  AND pg_temp.saldo_cli('KOGAN NATALIA') = 17500
                  AND (SELECT consumo_interno_pendiente FROM clientes_saldo WHERE id = c_alicia) = 63000
                  AND (SELECT saldo_cobrable FROM clientes_saldo WHERE id = c_alicia) = 0,
     'T01 saldos de clientes sin cambios (Alicia 63.000, Ana 106.500, KOGAN 17.500)');

  -- ── T02 vincular: permisos y protecciones ──
  PERFORM pg_temp.como('Belu');
  PERFORM pg_temp.falla(format('SELECT vincular_proveedor_cliente(%L)', c_alicia), 'administrador', 'T02a cajero no vincula');
  PERFORM pg_temp.como('Jimena');
  p_alicia := vincular_proveedor_cliente(c_alicia);
  PERFORM pg_temp.chk((SELECT cliente_id = c_alicia AND razon_social = 'GRION ALICIA' FROM proveedores WHERE id = p_alicia),
     'T02b crea el proveedor GRION ALICIA vinculado');
  PERFORM pg_temp.chk(es_proveedor_interno(p_alicia) AND NOT es_proveedor_interno(p_kogan), 'T02c Alicia es interna, KOGAN no');
  PERFORM pg_temp.falla(format('SELECT vincular_proveedor_cliente(%L)', c_alicia), 'ya está vinculado', 'T02d segundo vínculo del mismo cliente');
  PERFORM pg_temp.falla(format('SELECT vincular_proveedor_cliente(%L, %L)', c_ana, p_alicia), 'otro cliente', 'T02e proveedor ya vinculado a otro');
  PERFORM pg_temp.falla(format('UPDATE proveedores SET cliente_id = NULL WHERE id = %L', p_alicia), 'ficha del cliente', 'T02f update directo del vínculo');
  PERFORM pg_temp.falla(format('INSERT INTO proveedores (razon_social, cliente_id) VALUES (%L, %L)', 'X', c_ana), 'ficha del cliente', 'T02g insert con vínculo');
  PERFORM pg_temp.chk((SELECT count(*) FROM auditoria WHERE tabla_afectada = 'proveedores' AND registro_id = p_alicia) >= 2,
     'T02h alta y vínculo quedan en auditoría');

  -- ── T03 compensar sin vínculo ──
  PERFORM pg_temp.falla(format('SELECT registrar_cobro_cliente_v2(%L, %L::jsonb, NULL, %L, NULL, NULL, NULL, 0, %L::jsonb)',
       c_kogan, '[]', 'general', '{"monto": 1000}'), 'no está vinculado', 'T03 KOGAN sin vincular no compensa');

  -- ── T04 liquidar sueldo Alicia: 500.000 = 63.000 compensado + 437.000 transferencia ──
  SELECT count(*) INTO v_mov0 FROM movimientos_cuenta;
  SELECT count(*) INTO v_egr0 FROM egresos;
  PERFORM pg_temp.como('Belu');
  PERFORM pg_temp.falla(format('SELECT liquidar_sueldo(%L, %L, 1)', p_alicia, '2026-11-01'), 'administrador', 'T04a cajero no liquida');
  PERFORM pg_temp.como('Jimena');
  r := liquidar_sueldo(p_alicia, '2026-11-15', 500000,
         '[{"medio": "transferencia", "monto": 437000}]'::jsonb,
         jsonb_build_object('monto', 63000, 'venta_ids', jsonb_build_array(v992)));
  v_fac := (r->>'factura_id')::uuid;
  v_comp := (r->'detalle'->>'compensacion_id')::uuid;
  v_pago := (r->'detalle'->'pago'->>'pago_id')::uuid;
  PERFORM pg_temp.chk((SELECT letra = 'X' AND tipo_compra = 'servicios' AND iva = 0 AND total = 500000
                              AND numero_comprobante = 'Sueldo 11/2026' AND forma_pago = 'cuenta_corriente'
                       FROM facturas_compra WHERE id = v_fac),
     'T04b comprobante X de servicios "Sueldo 11/2026" por 500.000, sin IVA');
  PERFORM pg_temp.chk((SELECT saldo_pendiente FROM facturas_compra_saldo WHERE id = v_fac) = 0
                  AND pg_temp.saldo_prov(p_alicia) = 0, 'T04c el comprobante y el proveedor quedan en 0');
  PERFORM pg_temp.chk(pg_temp.saldo_cli('GRION ALICIA') = 0
                  AND (SELECT consumo_interno_pendiente FROM clientes_saldo WHERE id = c_alicia) = 0,
     'T04d Alicia ya no debe nada en cuenta corriente');
  PERFORM pg_temp.chk((SELECT estado_interno = 'finalizado' AND finalizada_por IS NOT NULL FROM ventas WHERE id = v992)
                  AND (SELECT estado_cuenta = 'finalizado' AND saldo_pendiente = 0 FROM ventas_cuenta_corriente_saldo WHERE id = v992),
     'T04e la venta 992 queda finalizada y saldada');
  PERFORM pg_temp.chk((SELECT count(*) = 1 AND bool_and(categoria = 'sueldo' AND monto = 437000 AND descripcion LIKE 'Sueldo — GRION ALICIA%')
                       FROM egresos WHERE pago_proveedor_id = v_pago),
     'T04f un egreso de categoría Sueldo por 437.000 ("Sueldo — GRION ALICIA")');
  PERFORM pg_temp.chk((SELECT count(*) = 1 AND bool_and(tipo = 'sueldo' AND monto = -437000 AND descripcion LIKE 'Sueldo — GRION ALICIA%')
                       FROM movimientos_cuenta WHERE referencia_id = v_pago),
     'T04g movimiento de cuenta tipo Sueldo −437.000');
  PERFORM pg_temp.chk(pg_temp.saldo_cuenta('Mercado Pago') = v_mp0 - 437000
                  AND pg_temp.saldo_cuenta('Efectivo') = v_ef0 AND pg_temp.saldo_cuenta('Galicia') = v_ga0,
     'T04h sale 437.000 de Mercado Pago (transferencia); Efectivo y Galicia igual');
  PERFORM pg_temp.chk((SELECT count(*) FROM movimientos_cuenta) = v_mov0 + 1 AND (SELECT count(*) FROM egresos) = v_egr0 + 1,
     'T04i la compensación no crea egresos ni movimientos de cuenta');
  PERFORM pg_temp.chk((SELECT monto = 63000 AND ventas_finalizadas = ARRAY[v992] FROM compensaciones WHERE id = v_comp)
                  AND (SELECT count(*) = 1 AND bool_and(forma_pago IS NULL AND monto = 63000) FROM pagos_cliente WHERE compensacion_id = v_comp)
                  AND (SELECT count(*) = 1 AND bool_and(forma_pago IS NULL AND monto = 63000) FROM pagos_proveedor WHERE compensacion_id = v_comp)
                  AND NOT EXISTS (SELECT 1 FROM pagos_proveedor_medios m JOIN pagos_proveedor p ON p.id = m.pago_proveedor_id WHERE p.compensacion_id = v_comp),
     'T04j compensación = un cobro y un pago de 63.000 sin medios');

  -- ── T05 mismo concepto y mes no se liquida dos veces ──
  PERFORM pg_temp.falla(format('SELECT liquidar_sueldo(%L, %L, 1000)', p_alicia, '2026-11-30'), 'Ya hay una liquidación', 'T05a Sueldo 11/2026 repetido');
  r2 := liquidar_sueldo(p_alicia, '2026-11-30', 250000, '[]'::jsonb, NULL, NULL, 'Aguinaldo');
  PERFORM pg_temp.chk(r2->>'numero' = 'Aguinaldo 11/2026' AND (r2->>'pendiente')::numeric = 250000
                  AND pg_temp.saldo_prov(p_alicia) = 250000,
     'T05b otro concepto (Aguinaldo) sí; sin pago queda pendiente 250.000');

  -- ── T06 validaciones de liquidar / v4 ──
  PERFORM pg_temp.falla(format('SELECT liquidar_sueldo(%L, %L, 1000)', p_kogan, '2026-11-01'), 'dueña o empleada', 'T06a no se liquida sueldo a un proveedor externo');
  PERFORM pg_temp.falla(format('SELECT liquidar_sueldo(%L, %L, 1000, %L::jsonb)', p_alicia, '2026-10-01', '[{"medio":"efectivo","monto":1500}]'),
       'supera el sueldo', 'T06b pagado mayor al sueldo');
  PERFORM pg_temp.falla(format('SELECT registrar_pago_proveedor_v4(%L, %L::jsonb, NULL, NULL, %L, NULL, NULL, NULL, NULL, 0, %L::jsonb)',
       p_alicia, '[]', 'turno', '{"monto": 100}'), 'solo desde Gestión', 'T06c compensación desde Local');
  PERFORM pg_temp.falla(format('SELECT registrar_pago_proveedor_v4(%L, %L::jsonb, NULL, NULL, %L, NULL, NULL, NULL, NULL, 0, %L::jsonb)',
       p_alicia, '[]', 'general', '{"monto": 100}'), 'Las ventas a compensar suman', 'T06d Alicia ya no tiene ventas para compensar');

  -- ── T07 compensación parcial: Ana Julia, sueldo 300.000, compensa 90.000 (sin elegir ventas) + 100.000 efectivo ──
  p_ana := vincular_proveedor_cliente(c_ana);
  r := liquidar_sueldo(p_ana, '2026-11-01', 300000, '[{"medio": "efectivo", "monto": 100000}]'::jsonb, '{"monto": 90000}'::jsonb);
  v_comp := (r->'detalle'->>'compensacion_id')::uuid;
  PERFORM pg_temp.chk((SELECT estado_interno FROM ventas WHERE id = v661) = 'finalizado'
                  AND (SELECT estado_interno FROM ventas WHERE id = v667) = 'pendiente'
                  AND (SELECT saldo_pendiente FROM ventas_cuenta_corriente_saldo WHERE id = v667) = 16500,
     'T07a toma la más vieja: 661 entera (finalizada) y 9.500 de la 667 (sigue a revisar, debe 16.500)');
  PERFORM pg_temp.chk(pg_temp.saldo_cli('LOPEZ ANA JULIA') = 16500
                  AND (SELECT consumo_interno_pendiente FROM clientes_saldo WHERE id = c_ana) = 16500
                  AND (SELECT saldo_cobrable FROM clientes_saldo WHERE id = c_ana) = 0,
     'T07b Ana debe 16.500 (consumo interno pendiente), nada cobrable');
  PERFORM pg_temp.chk(pg_temp.saldo_prov(p_ana) = 110000 AND (r->>'pendiente')::numeric = 110000,
     'T07c al proveedor Ana se le deben 110.000');
  PERFORM pg_temp.chk(pg_temp.saldo_cuenta('Efectivo') = v_ef0 - 100000
                  AND EXISTS (SELECT 1 FROM movimientos_cuenta m JOIN cuentas c ON c.id = m.cuenta_id
                              WHERE c.nombre = 'Efectivo' AND m.tipo = 'sueldo' AND m.monto = -100000),
     'T07d el efectivo de Gestión baja 100.000 como Sueldo');
  PERFORM pg_temp.falla(format('SELECT editar_venta_interna(%L::uuid, %L::jsonb, %s)', v667, '[]', (SELECT version FROM ventas WHERE id = v667)), 'cobros aplicados', 'T07e la 667 ya no se edita (tiene una compensación aplicada)');

  -- ── T08 lo que no se puede revertir suelto ──
  SELECT a.id INTO v_aud FROM auditoria a JOIN pagos_proveedor p ON p.id = a.registro_id
  WHERE a.tabla_afectada = 'pagos_proveedor' AND a.accion = 'alta' AND p.compensacion_id = v_comp;
  PERFORM pg_temp.falla(format('SELECT revertir_movimiento(%L)', v_aud), 'parte de una compensación', 'T08a Historial no revierte un lado de la compensación');
  SELECT a.id INTO v_apl FROM pagos_proveedor_aplicaciones a JOIN pagos_proveedor p ON p.id = a.pago_proveedor_id
  WHERE p.compensacion_id = v_comp LIMIT 1;
  PERFORM pg_temp.falla(format('SELECT desaplicar_pago(%L)', v_apl), 'parte de una compensación', 'T08b no se quita una aplicación de la compensación');
  SELECT a.id INTO v_apl FROM pagos_cliente_aplicaciones a JOIN pagos_cliente p ON p.id = a.pago_cliente_id
  WHERE p.compensacion_id = v_comp LIMIT 1;
  PERFORM pg_temp.falla(format('SELECT desaplicar_cobro(%L)', v_apl), 'parte de una compensación', 'T08c ídem del lado del cliente');
  PERFORM pg_temp.falla(format('SELECT desvincular_proveedor_cliente(%L)', p_ana), 'compensaciones vigentes', 'T08d no se desvincula con compensaciones vigentes');

  -- ── T09 revertir la compensación de Ana ──
  PERFORM pg_temp.falla(format('SELECT revertir_compensacion(%L, %L)', v_comp, ' '), 'motivo', 'T09a sin motivo no');
  r2 := revertir_compensacion(v_comp, 'prueba');
  PERFORM pg_temp.chk((SELECT estado_interno FROM ventas WHERE id = v661) = 'pendiente'
                  AND (SELECT estado_interno FROM ventas WHERE id = v667) = 'pendiente'
                  AND pg_temp.saldo_cli('LOPEZ ANA JULIA') = 106500
                  AND (SELECT consumo_interno_pendiente FROM clientes_saldo WHERE id = c_ana) = 106500,
     'T09b Ana vuelve a deber 106.500 y la 661 vuelve a "a revisar"');
  PERFORM pg_temp.chk(pg_temp.saldo_prov(p_ana) = 200000, 'T09c al proveedor Ana se le deben 200.000 (300.000 − 100.000 pagados)');
  PERFORM pg_temp.chk(NOT EXISTS (SELECT 1 FROM pagos_proveedor_aplicaciones a JOIN pagos_proveedor p ON p.id = a.pago_proveedor_id
                                  WHERE p.compensacion_id = v_comp AND a.revertida_at IS NULL)
                  AND (SELECT revertida_motivo = 'prueba' FROM compensaciones WHERE id = v_comp),
     'T09d aplicaciones revertidas y compensación marcada');
  PERFORM pg_temp.falla(format('SELECT revertir_compensacion(%L, %L)', v_comp, 'otra vez'), 'ya fue revertida', 'T09e no se revierte dos veces');
  PERFORM desvincular_proveedor_cliente(p_ana);
  PERFORM pg_temp.chk((SELECT cliente_id IS NULL FROM proveedores WHERE id = p_ana), 'T09f revertida, sí se desvincula');

  -- ── T10 revertir el pago de sueldo de Alicia desde el Historial ──
  SELECT a.id INTO STRICT v_aud FROM auditoria a WHERE a.tabla_afectada = 'pagos_proveedor' AND a.accion = 'alta' AND a.registro_id = v_pago;
  PERFORM revertir_movimiento(v_aud);
  PERFORM pg_temp.chk(pg_temp.saldo_cuenta('Mercado Pago') = v_mp0
                  AND EXISTS (SELECT 1 FROM movimientos_cuenta WHERE referencia_id = v_pago AND tipo = 'sueldo' AND monto = 437000)
                  AND EXISTS (SELECT 1 FROM egresos WHERE revierte_egreso_id IS NOT NULL AND categoria = 'sueldo' AND monto = -437000
                                AND descripcion = 'Reversion de sueldo'),
     'T10 la reversión devuelve 437.000 a Mercado Pago como Sueldo y el egreso espejo es Sueldo');

  -- ── T11 KOGAN (externo, proveedor existente): cobro con compensación y pago normal ──
  PERFORM vincular_proveedor_cliente(c_kogan, p_kogan);
  r := registrar_cobro_cliente_v2(c_kogan, '[]'::jsonb, NULL, 'general', NULL, NULL, NULL, 0, '{"monto": 17500}'::jsonb);
  PERFORM pg_temp.chk(pg_temp.saldo_cli('KOGAN NATALIA') = 0 AND pg_temp.saldo_prov(p_kogan) = 82500 AND r->'cobro' = 'null'::jsonb,
     'T11a cobro solo por compensación: cliente KOGAN 0, proveedor 82.500');
  r := registrar_pago_proveedor_v4(p_kogan, '[{"medio":"transferencia","monto":82500}]'::jsonb, NULL, NULL, 'general');
  v_pago := (r->'pago'->>'pago_id')::uuid;
  PERFORM pg_temp.chk(pg_temp.saldo_prov(p_kogan) = 0
                  AND (SELECT bool_and(categoria = 'pago_proveedor' AND descripcion LIKE 'Pago a proveedor%') FROM egresos WHERE pago_proveedor_id = v_pago)
                  AND (SELECT bool_and(tipo = 'pago_proveedor' AND descripcion IS NULL) FROM movimientos_cuenta WHERE referencia_id = v_pago),
     'T11b a un proveedor externo sigue siendo "Pago a proveedor" (v4 sin compensación = v3)');
  PERFORM pg_temp.falla(format('SELECT registrar_cobro_cliente_v2(%L, %L::jsonb, NULL, %L, NULL, NULL, NULL, 0, %L::jsonb)',
       c_kogan, '[]', 'general', '{"monto": 1}'), 'suman', 'T11c no se compensa más de lo que se debe');

  -- ── T12 cobro + compensación juntos (KOGAN debe de nuevo) ──
  -- Simula una venta a cta. cte. de 30.000 sin pasar por confirmar_venta (no consume numeración).
  INSERT INTO ventas (numero, cliente_id, usuario_id, forma_pago, subtotal, total, precio_oficial, precio_cobrado, estado)
  OVERRIDING SYSTEM VALUE
  SELECT -76001, c_kogan, (SELECT id FROM perfiles WHERE nombre = 'Jimena'), 'cuenta_corriente', 30000, 30000, 30000, 30000, 'sin_facturar';
  PERFORM cargar_factura_compra(p_kogan, 'factura', 'X', NULL, 'PRUEBA-76', CURRENT_DATE, NULL, 'cuenta_corriente',
          '[{"descripcion":"prueba","cantidad":1,"precio_unitario_sin_iva":12000}]'::jsonb, NULL, 0, 'servicios');
  v_mp0 := pg_temp.saldo_cuenta('Mercado Pago');
  r := registrar_cobro_cliente_v2(c_kogan, '[{"forma_pago":"transferencia","monto":18000}]'::jsonb, NULL, 'general',
                                  NULL, NULL, NULL, 0, '{"monto": 12000}'::jsonb);
  PERFORM pg_temp.chk(pg_temp.saldo_cli('KOGAN NATALIA') = 0 AND pg_temp.saldo_prov(p_kogan) = 0
                  AND pg_temp.saldo_cuenta('Mercado Pago') = v_mp0 + 18000,
     'T12 venta 30.000 = 12.000 compensados + 18.000 transferencia (entra a Mercado Pago)');
END $$;

SELECT 'TODAS LAS PRUEBAS OK' AS resultado;
ROLLBACK;
