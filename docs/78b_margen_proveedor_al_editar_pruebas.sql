-- =====================================================================================
-- docs/78b — Pruebas de docs/78 (márgenes del proveedor al editar + red de seguridad de la factura)
-- =====================================================================================
-- Se corre DESPUÉS del cuerpo de docs/78 dentro de UNA transacción que nunca se confirma: el bloque
-- termina SIEMPRE con RAISE EXCEPTION 'RESULTADO: …' (todo vuelve atrás, también en producción).
-- Runner usado (2026-12-08): BEGIN + docs/78 sin sus BEGIN/COMMIT + este archivo, con
--   supabase db query --linked -f runner.sql < /dev/null
-- Productos y facturas de prueba se crean acá y desaparecen con el rollback.
-- =====================================================================================
DO $$
DECLARE
  v_admin uuid := (SELECT id FROM perfiles WHERE nombre = 'Admin de prueba' AND activo);
  v_cajero uuid := (SELECT id FROM perfiles WHERE nombre = 'Cajero de prueba' AND activo);
  v_blumen uuid := (SELECT id FROM proveedores WHERE razon_social ILIKE '%BLUMEN%');
  v_charko uuid := (SELECT id FROM proveedores WHERE razon_social ILIKE '%CHARKO%');
  v_woody uuid := (SELECT id FROM proveedores WHERE razon_social ILIKE '%WOODY%');
  p1 uuid; p2 uuid; p3 uuid; p4 uuid; p5 uuid; p6 uuid;
  v_fc uuid; v_item uuid; v_plan jsonb;
  r record;
  ok text[] := '{}';
  falla text[] := '{}';
  v_err text;
  v_restantes int;
BEGIN
  -- Con datos de producción la PARTE B ya corrió: no quedan productos 0/0 bajo proveedor con default.
  SELECT count(*) INTO v_restantes FROM productos p JOIN proveedores pv ON pv.id = p.proveedor_id
  WHERE p.margen_1 = 0 AND p.margen_2 = 0 AND (pv.margen_1_default <> 0 OR pv.margen_2_default <> 0);
  IF v_restantes = 0 THEN ok := ok || 'B: 0 productos en 0/0'::text; ELSE falla := falla || ('B: quedan ' || v_restantes); END IF;

  -- Productos de prueba (como admin: el alta con márgenes ≠ default lo pide).
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  INSERT INTO productos (nombre, proveedor_id, margen_1, margen_2, precio_manual) VALUES ('ZZ PRUEBA 78 P1', NULL, 0, 0, 5000) RETURNING id INTO p1;
  INSERT INTO productos (nombre, proveedor_id, margen_1, margen_2, costo) VALUES ('ZZ PRUEBA 78 P2', v_charko, 55, 20, 1000) RETURNING id INTO p2;
  INSERT INTO productos (nombre, proveedor_id, margen_1, margen_2, costo) VALUES ('ZZ PRUEBA 78 P3', NULL, 0, 0, 1000) RETURNING id INTO p3;
  INSERT INTO productos (nombre, proveedor_id, margen_1, margen_2, precio_manual) VALUES ('ZZ PRUEBA 78 P4', v_blumen, 0, 0, 9999) RETURNING id INTO p4;
  INSERT INTO productos (nombre, proveedor_id, margen_1, margen_2, costo) VALUES ('ZZ PRUEBA 78 P5', v_blumen, 55, 20, 500) RETURNING id INTO p5;
  INSERT INTO productos (nombre, proveedor_id, margen_1, margen_2, precio_manual) VALUES ('ZZ PRUEBA 78 P6', v_blumen, 0, 0, 7777) RETURNING id INTO p6;

  -- T1 cajero: le pone proveedor a un producto 0/0 (como desde la ficha) → hereda 100/20, sin error.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_cajero, 'role', 'authenticated')::text, true);
  BEGIN
    UPDATE productos SET proveedor_id = v_charko WHERE id = p1;
    SELECT * INTO r FROM productos WHERE id = p1;
    IF r.margen_1 = 100 AND r.margen_2 = 20 AND r.precio_manual = 5000 THEN ok := ok || 'T1 cajero asigna proveedor → 100/20'::text;
    ELSE falla := falla || ('T1 quedó ' || r.margen_1 || '/' || r.margen_2); END IF;
  EXCEPTION WHEN OTHERS THEN falla := falla || ('T1 error: ' || SQLERRM); END;

  -- T2 cajero: cambia margen sin cambiar proveedor → sigue prohibido.
  BEGIN
    UPDATE productos SET margen_1 = 10 WHERE id = p2;
    falla := falla || 'T2 cajero pudo cambiar margen'::text;
  EXCEPTION WHEN OTHERS THEN ok := ok || ('T2 cajero margen a mano: ' || left(SQLERRM, 40)); END;

  -- T3 cajero: cambia proveedor Y pone márgenes que no son los default → prohibido.
  BEGIN
    UPDATE productos SET proveedor_id = v_woody, margen_1 = 10, margen_2 = 0 WHERE id = p2;
    falla := falla || 'T3 cajero pudo poner margen inventado'::text;
  EXCEPTION WHEN OTHERS THEN ok := ok || 'T3 cajero proveedor + margen inventado: rechazado'::text; END;

  -- T4 admin: cambia proveedor sin tocar márgenes (55/20 a mano) → default del nuevo (200/20).
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  UPDATE productos SET proveedor_id = v_woody WHERE id = p2;
  SELECT * INTO r FROM productos WHERE id = p2;
  IF r.margen_1 = 200 AND r.margen_2 = 20 THEN ok := ok || 'T4 admin cambia proveedor → 200/20'::text;
  ELSE falla := falla || ('T4 quedó ' || r.margen_1 || '/' || r.margen_2); END IF;

  -- T5 admin: cambia proveedor Y márgenes en la misma edición → se respetan los suyos.
  UPDATE productos SET proveedor_id = v_blumen, margen_1 = 70, margen_2 = 10 WHERE id = p3;
  SELECT * INTO r FROM productos WHERE id = p3;
  IF r.margen_1 = 70 AND r.margen_2 = 10 THEN ok := ok || 'T5 admin proveedor + márgenes propios → 70/10'::text;
  ELSE falla := falla || ('T5 quedó ' || r.margen_1 || '/' || r.margen_2); END IF;

  -- T6 sacarle el proveedor no toca márgenes.
  UPDATE productos SET proveedor_id = NULL WHERE id = p3;
  SELECT * INTO r FROM productos WHERE id = p3;
  IF r.margen_1 = 70 AND r.margen_2 = 10 THEN ok := ok || 'T6 sin proveedor → márgenes iguales'::text;
  ELSE falla := falla || ('T6 quedó ' || r.margen_1 || '/' || r.margen_2); END IF;

  -- T7 misma edición sin cambiar proveedor (ej. el nombre) no toca márgenes.
  UPDATE productos SET nombre = 'ZZ PRUEBA 78 P5 BIS' WHERE id = p5;
  SELECT * INTO r FROM productos WHERE id = p5;
  IF r.margen_1 = 55 AND r.margen_2 = 20 THEN ok := ok || 'T7 editar otra cosa → 55/20'::text;
  ELSE falla := falla || ('T7 quedó ' || r.margen_1 || '/' || r.margen_2); END IF;

  -- T8 factura BLUMEN (admin): P4 ya es BLUMEN con 0/0 y precio manual → 100/20, sin manual.
  --     P5 ya es BLUMEN con 55/20 → se respetan. P6 va como ítem libre (se vincula en T9).
  v_fc := cargar_factura_compra(v_blumen, 'factura', 'A', '9999', 'ZZ78', current_date, current_date,
    'cuenta_corriente', jsonb_build_array(
      jsonb_build_object('producto_id', p4, 'descripcion', 'P4', 'cantidad', 1, 'precio_unitario_sin_iva', 1000),
      jsonb_build_object('producto_id', p5, 'descripcion', 'P5', 'cantidad', 1, 'precio_unitario_sin_iva', 1000),
      jsonb_build_object('producto_id', NULL, 'descripcion', 'P6 libre', 'cantidad', 1, 'precio_unitario_sin_iva', 2000)));
  SELECT * INTO r FROM productos WHERE id = p4;
  IF r.margen_1 = 100 AND r.margen_2 = 20 AND r.precio_manual IS NULL AND r.costo = 1000 THEN
    ok := ok || ('T8a factura, mismo proveedor y 0/0 → 100/20, precio ' || r.precio_venta);
  ELSE falla := falla || ('T8a quedó ' || r.margen_1 || '/' || r.margen_2 || ' manual ' || coalesce(r.precio_manual::text, 'null')); END IF;
  SELECT * INTO r FROM productos WHERE id = p5;
  IF r.margen_1 = 55 AND r.margen_2 = 20 AND r.costo = 1000 THEN ok := ok || 'T8b factura, mismo proveedor y 55/20 → se respeta'::text;
  ELSE falla := falla || ('T8b quedó ' || r.margen_1 || '/' || r.margen_2); END IF;

  -- T9 vincular el ítem libre después (docs/56) a P6 (BLUMEN, 0/0) → plan y aplicar heredan.
  SELECT id INTO v_item FROM facturas_compra_items WHERE factura_compra_id = v_fc AND producto_id IS NULL;
  v_plan := plan_costo_vinculo_item(v_item, p6);
  IF (v_plan->>'hereda_margen')::boolean AND (v_plan->>'margen_1_nuevo')::numeric = 100 THEN
    ok := ok || ('T9a plan hereda, precio_nuevo ' || (v_plan->>'precio_nuevo'));
  ELSE falla := falla || ('T9a plan ' || v_plan::text); END IF;
  PERFORM aplicar_costo_vinculo_item(v_item, p6);
  SELECT * INTO r FROM productos WHERE id = p6;
  IF r.margen_1 = 100 AND r.margen_2 = 20 AND r.costo = 2000 AND r.precio_manual IS NULL THEN ok := ok || 'T9b aplicar → 100/20'::text;
  ELSE falla := falla || ('T9b quedó ' || r.margen_1 || '/' || r.margen_2); END IF;

  -- T10 nota de crédito nunca toca márgenes (docs/55): P3 sin proveedor ahora, 70/10.
  PERFORM cargar_factura_compra(v_blumen, 'nota_credito', 'A', '9999', 'ZZ78NC', current_date, current_date,
    'cuenta_corriente', jsonb_build_array(jsonb_build_object('producto_id', p3, 'descripcion', 'P3', 'cantidad', 1, 'precio_unitario_sin_iva', 1000)));
  SELECT * INTO r FROM productos WHERE id = p3;
  IF r.margen_1 = 70 AND r.proveedor_id IS NULL THEN ok := ok || 'T10 nota de crédito no toca'::text;
  ELSE falla := falla || ('T10 quedó ' || r.margen_1 || '/' || r.margen_2); END IF;

  RAISE EXCEPTION 'RESULTADO: % OK, % FALLAS. FALLAS=% | OK=%',
    cardinality(ok), cardinality(falla), array_to_string(falla, ' ; '), array_to_string(ok, ' ; ');
END $$;
