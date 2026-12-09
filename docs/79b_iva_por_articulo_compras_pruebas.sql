-- =====================================================================================
-- docs/79b — Pruebas de docs/79 (IVA por artículo en facturas de compra)
-- =====================================================================================
-- Se corre DESPUÉS del cuerpo de docs/79 dentro de UNA transacción que nunca se confirma: el bloque
-- termina SIEMPRE con RAISE EXCEPTION 'RESULTADO: …' (todo vuelve atrás, también en producción).
-- Runner: BEGIN + docs/79 sin sus BEGIN/COMMIT + este archivo, con
--   supabase db query --linked -f runner.sql < /dev/null
-- Ítems libres (sin producto): no tocan stock ni costos.
-- =====================================================================================
DO $$
DECLARE
  v_admin uuid := (SELECT id FROM perfiles WHERE nombre = 'Admin de prueba' AND activo);
  v_prov uuid := (SELECT id FROM proveedores WHERE razon_social ILIKE '%BLUMEN%');
  v_fc uuid;
  f record;
  ok text[] := '{}';
  falla text[] := '{}';
  v_n int;
  -- A 1000 × 1 con IVA, B 500 × 2 exento, C 333,33 × 1 − 10 % con IVA (299,997 → 300,00).
  v_mixtos jsonb := jsonb_build_array(
    jsonb_build_object('producto_id', NULL, 'descripcion', 'ZZ79 A', 'cantidad', 1, 'precio_unitario_sin_iva', 1000, 'iva_alicuota', 21),
    jsonb_build_object('producto_id', NULL, 'descripcion', 'ZZ79 B', 'cantidad', 2, 'precio_unitario_sin_iva', 500, 'iva_alicuota', 0),
    jsonb_build_object('producto_id', NULL, 'descripcion', 'ZZ79 C', 'cantidad', 1, 'precio_unitario_sin_iva', 333.33, 'descuento_porcentaje', 10, 'iva_alicuota', 21));
  v_viejos jsonb := jsonb_build_array(
    jsonb_build_object('producto_id', NULL, 'descripcion', 'ZZ79 V1', 'cantidad', 3, 'precio_unitario_sin_iva', 123.45),
    jsonb_build_object('producto_id', NULL, 'descripcion', 'ZZ79 V2', 'cantidad', 1, 'precio_unitario_sin_iva', 999.99));
BEGIN
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);

  -- T0 historial: ningún ítem sin alícuota y cada uno con la de su factura.
  SELECT count(*) INTO v_n FROM facturas_compra_items i JOIN facturas_compra fc ON fc.id = i.factura_compra_id
  WHERE i.iva_alicuota IS DISTINCT FROM fc.iva_alicuota;
  IF v_n = 0 THEN ok := ok || 'T0 historial con la alícuota de su factura'::text; ELSE falla := falla || ('T0 ' || v_n || ' distintos'); END IF;
  SELECT count(*) INTO v_n FROM facturas_compra_saldo WHERE iva_mixto;
  IF v_n = 0 THEN ok := ok || 'T0b ninguna mixta todavía'::text; ELSE falla := falla || ('T0b ' || v_n || ' mixtas'); END IF;

  -- T1 factura mixta: sin IVA 2300; neto gravado 1300 → IVA 273; total 2573; cabecera 21; mixta.
  v_fc := cargar_factura_compra(v_prov, 'factura', 'A', '9979', 'ZZ79-1', current_date, current_date, 'cuenta_corriente', v_mixtos, p_iva_alicuota => 21);
  SELECT * INTO f FROM facturas_compra_saldo WHERE id = v_fc;
  IF f.total_sin_iva = 2300 AND f.iva = 273 AND f.total = 2573 AND f.iva_alicuota = 21 AND f.iva_mixto THEN
    ok := ok || 'T1 mixta: 2300 + IVA 273 = 2573, cabecera 21, mixta'::text;
  ELSE falla := falla || format('T1 sin IVA %s IVA %s total %s cab %s mixta %s', f.total_sin_iva, f.iva, f.total, f.iva_alicuota, f.iva_mixto); END IF;
  SELECT count(*) INTO v_n FROM facturas_compra_items WHERE factura_compra_id = v_fc AND iva_alicuota = 0;
  IF v_n = 1 THEN ok := ok || 'T1b 1 ítem exento guardado'::text; ELSE falla := falla || ('T1b exentos ' || v_n); END IF;

  -- T2 app vieja (ítems sin alícuota), exento: todo 0.
  v_fc := cargar_factura_compra(v_prov, 'remito', 'R', '9979', 'ZZ79-2', current_date, current_date, 'cuenta_corriente', v_viejos, p_iva_alicuota => 0);
  SELECT * INTO f FROM facturas_compra_saldo WHERE id = v_fc;
  SELECT count(*) INTO v_n FROM facturas_compra_items WHERE factura_compra_id = v_fc AND iva_alicuota = 0;
  IF f.iva = 0 AND f.iva_alicuota = 0 AND NOT f.iva_mixto AND v_n = 2 THEN ok := ok || 'T2 app vieja exento → ítems 0, IVA 0'::text;
  ELSE falla := falla || format('T2 IVA %s cab %s ítems0 %s', f.iva, f.iva_alicuota, v_n); END IF;

  -- T3 app vieja con 21: igual que la fórmula anterior ROUND(total sin IVA × 21 %).
  v_fc := cargar_factura_compra(v_prov, 'factura', 'A', '9979', 'ZZ79-3', current_date, current_date, 'cuenta_corriente', v_viejos, p_iva_alicuota => 21);
  SELECT * INTO f FROM facturas_compra_saldo WHERE id = v_fc;
  IF f.iva = ROUND(f.total_sin_iva * 0.21, 2) AND f.iva_alicuota = 21 AND NOT f.iva_mixto THEN
    ok := ok || format('T3 app vieja 21%%: %s → IVA %s (igual que antes)', f.total_sin_iva, f.iva);
  ELSE falla := falla || format('T3 IVA %s esperado %s', f.iva, ROUND(f.total_sin_iva * 0.21, 2)); END IF;

  -- T4 todos los ítems exentos aunque el comprobante diga 21 → cabecera 0, IVA 0.
  v_fc := cargar_factura_compra(v_prov, 'factura', 'A', '9979', 'ZZ79-4', current_date, current_date, 'cuenta_corriente',
    jsonb_build_array(jsonb_build_object('producto_id', NULL, 'descripcion', 'ZZ79 L', 'cantidad', 1, 'precio_unitario_sin_iva', 800, 'iva_alicuota', 0)),
    p_iva_alicuota => 21);
  SELECT * INTO f FROM facturas_compra_saldo WHERE id = v_fc;
  IF f.iva = 0 AND f.total = 800 AND f.iva_alicuota = 0 AND NOT f.iva_mixto THEN ok := ok || 'T4 todo exento → cabecera Exento'::text;
  ELSE falla := falla || format('T4 IVA %s total %s cab %s', f.iva, f.total, f.iva_alicuota); END IF;

  -- T5 alícuota inválida en un ítem → error legible.
  BEGIN
    PERFORM cargar_factura_compra(v_prov, 'factura', 'A', '9979', 'ZZ79-5', current_date, current_date, 'cuenta_corriente',
      jsonb_build_array(jsonb_build_object('producto_id', NULL, 'descripcion', 'ZZ79 X', 'cantidad', 1, 'precio_unitario_sin_iva', 100, 'iva_alicuota', 10.5)));
    falla := falla || 'T5 aceptó 10,5'::text;
  EXCEPTION WHEN OTHERS THEN ok := ok || ('T5 rechaza 10,5: ' || left(SQLERRM, 45)); END;

  -- T6 nota de crédito mixta: mismo cálculo.
  v_fc := cargar_factura_compra(v_prov, 'nota_credito', 'A', '9979', 'ZZ79-6', current_date, current_date, 'cuenta_corriente', v_mixtos, p_iva_alicuota => 21);
  SELECT * INTO f FROM facturas_compra_saldo WHERE id = v_fc;
  IF f.iva = 273 AND f.total = 2573 AND f.iva_mixto THEN ok := ok || 'T6 NC mixta: IVA 273'::text;
  ELSE falla := falla || format('T6 IVA %s total %s', f.iva, f.total); END IF;

  -- Edición sobre la mixta de T1.
  SELECT id INTO v_fc FROM facturas_compra WHERE numero_comprobante = 'ZZ79-1';

  -- T7 app vieja edita el número y manda la misma alícuota (21) → no aplana, importes iguales.
  PERFORM editar_factura_compra(v_fc, p_numero_comprobante => 'ZZ79-1B', p_iva_alicuota => 21, p_tipo_comprobante => 'factura', p_ajuste_redondeo => 0);
  SELECT * INTO f FROM facturas_compra_saldo WHERE id = v_fc;
  IF f.numero_comprobante = 'ZZ79-1B' AND f.iva = 273 AND f.total = 2573 AND f.iva_mixto THEN ok := ok || 'T7 misma alícuota → sigue mixta'::text;
  ELSE falla := falla || format('T7 IVA %s total %s mixta %s', f.iva, f.total, f.iva_mixto); END IF;

  -- T8 Mixto → "IVA 21%" a todos (p_iva_a_todos): IVA = ROUND(2300 × 21 %) = 483.
  PERFORM editar_factura_compra(v_fc, p_iva_alicuota => 21, p_iva_a_todos => true);
  SELECT * INTO f FROM facturas_compra_saldo WHERE id = v_fc;
  IF f.iva = 483 AND f.total = 2783 AND NOT f.iva_mixto THEN ok := ok || 'T8 21% a todos → IVA 483'::text;
  ELSE falla := falla || format('T8 IVA %s total %s mixta %s', f.iva, f.total, f.iva_mixto); END IF;

  -- T9 → Exento (otra alícuota que la cabecera): todos 0, IVA 0, cabecera 0.
  PERFORM editar_factura_compra(v_fc, p_iva_alicuota => 0);
  SELECT * INTO f FROM facturas_compra_saldo WHERE id = v_fc;
  SELECT count(*) INTO v_n FROM facturas_compra_items WHERE factura_compra_id = v_fc AND iva_alicuota <> 0;
  IF f.iva = 0 AND f.total = 2300 AND f.iva_alicuota = 0 AND v_n = 0 THEN ok := ok || 'T9 a Exento → todos 0'::text;
  ELSE falla := falla || format('T9 IVA %s total %s cab %s otros %s', f.iva, f.total, f.iva_alicuota, v_n); END IF;

  -- T10 la firma vieja (10 parámetros) ya no existe: una sola editar_factura_compra.
  SELECT count(*) INTO v_n FROM pg_proc WHERE proname = 'editar_factura_compra';
  IF v_n = 1 THEN ok := ok || 'T10 una sola editar_factura_compra'::text; ELSE falla := falla || ('T10 hay ' || v_n); END IF;

  -- T11 la vista sigue con security_invoker.
  SELECT count(*) INTO v_n FROM pg_class WHERE relname = 'facturas_compra_saldo' AND 'security_invoker=on' = ANY (reloptions);
  IF v_n = 1 THEN ok := ok || 'T11 vista con security_invoker'::text; ELSE falla := falla || 'T11 vista SIN security_invoker'::text; END IF;

  RAISE EXCEPTION 'RESULTADO: % OK, % FALLAS. FALLAS=% | OK=%',
    cardinality(ok), cardinality(falla), array_to_string(falla, ' ; '), array_to_string(ok, ' ; ');
END $$;
