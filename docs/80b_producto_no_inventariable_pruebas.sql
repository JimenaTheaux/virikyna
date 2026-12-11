-- =====================================================================================
-- docs/80b — Pruebas de docs/80 (producto solo para facturas: SERVICIO DE ENVIO)
-- =====================================================================================
-- Se corre DESPUÉS del cuerpo de docs/80 dentro de UNA transacción que nunca se confirma: el bloque
-- termina SIEMPRE con RAISE EXCEPTION 'RESULTADO: …' (todo vuelve atrás, también en producción).
-- Runner: BEGIN + docs/80 sin sus BEGIN/COMMIT + este archivo, con
--   supabase db query --linked -f runner.sql < /dev/null
-- Producto común de control: uno activo con costo > 0 y al menos 2 de stock en el local.
-- =====================================================================================
DO $$
DECLARE
  v_admin uuid := (SELECT id FROM perfiles WHERE nombre = 'Admin de prueba' AND activo);
  v_prov uuid := (SELECT id FROM proveedores WHERE razon_social ILIKE '%BLUMEN%');
  v_envio uuid := (SELECT id FROM productos WHERE nombre = 'SERVICIO DE ENVIO' AND codigo_barras = '9999999999');
  v_comun uuid;
  v_stock_comun numeric;
  v_hist_antes int;
  v_fc uuid;
  v_item uuid;
  v_plan jsonb;
  f record;
  p record;
  ok text[] := '{}';
  falla text[] := '{}';
  v_n numeric;
BEGIN
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);

  SELECT pr.id, s.cantidad INTO v_comun, v_stock_comun
  FROM productos pr JOIN stock_ubicaciones s ON s.producto_id = pr.id AND s.ubicacion = 'local'
  WHERE pr.estado = 'activo' AND NOT pr.no_inventariable AND pr.costo > 0 AND s.cantidad >= 2
  ORDER BY pr.nombre LIMIT 1;
  SELECT count(*) INTO v_hist_antes FROM productos_precios_historial WHERE producto_id = v_envio;

  -- T0 estado después de la migración.
  SELECT * INTO p FROM productos WHERE id = v_envio;
  SELECT COALESCE(SUM(cantidad), 0) INTO v_n FROM stock_ubicaciones WHERE producto_id = v_envio;
  IF p.no_inventariable AND v_n = 0 AND p.costo = 0 AND p.precio_venta = 0
     AND (SELECT count(*) FROM productos WHERE no_inventariable) = 1 THEN
    ok := ok || 'T0 solo SERVICIO DE ENVIO marcado, stock 0, costo y precio 0'::text;
  ELSE falla := falla || format('T0 marca %s stock %s costo %s precio %s', p.no_inventariable, v_n, p.costo, p.precio_venta); END IF;
  SELECT COALESCE(SUM(m.cantidad), 0) INTO v_n FROM movimientos_stock m JOIN facturas_compra fc ON fc.id = m.referencia_id
  WHERE m.producto_id = v_envio AND fc.numero_comprobante = '01629';
  IF v_n = 0 THEN ok := ok || 'T0b factura 01629: neto de stock del envío 0'::text; ELSE falla := falla || ('T0b neto ' || v_n); END IF;

  -- T1 factura con envío (21 %) + producto común: el envío no mueve stock ni costo; el común sí.
  v_fc := cargar_factura_compra(v_prov, 'factura', 'A', '9980', 'ZZ80-1', current_date, current_date, 'cuenta_corriente',
    jsonb_build_array(
      jsonb_build_object('producto_id', v_comun, 'descripcion', 'X', 'cantidad', 2, 'precio_unitario_sin_iva', 1000, 'iva_alicuota', 21),
      jsonb_build_object('producto_id', v_envio, 'descripcion', 'SERVICIO DE ENVIO', 'cantidad', 1, 'precio_unitario_sin_iva', 8264.46, 'iva_alicuota', 21)),
    p_iva_alicuota => 21);
  SELECT * INTO f FROM facturas_compra WHERE id = v_fc;
  SELECT * INTO p FROM productos WHERE id = v_envio;
  IF f.total_sin_iva = 10264.46 AND f.iva = ROUND(10264.46 * 0.21, 2) THEN
    ok := ok || format('T1 total con el envío: %s + IVA %s', f.total_sin_iva, f.iva);
  ELSE falla := falla || format('T1 sin IVA %s IVA %s', f.total_sin_iva, f.iva); END IF;
  IF NOT EXISTS (SELECT 1 FROM movimientos_stock WHERE producto_id = v_envio AND referencia_id = v_fc)
     AND p.costo = 0 AND p.margen_1 = 0 AND p.margen_2 = 0 AND p.proveedor_id IS NULL AND p.precio_venta = 0
     AND EXISTS (SELECT 1 FROM facturas_compra_items WHERE factura_compra_id = v_fc AND producto_id = v_envio) THEN
    ok := ok || 'T1b envío: línea guardada con su producto, sin stock, costo, márgenes ni precio'::text;
  ELSE falla := falla || format('T1b envío costo %s m %s/%s prov %s precio %s', p.costo, p.margen_1, p.margen_2, p.proveedor_id, p.precio_venta); END IF;
  SELECT cantidad INTO v_n FROM stock_ubicaciones WHERE producto_id = v_comun AND ubicacion = 'local';
  IF v_n = v_stock_comun + 2 AND (SELECT costo FROM productos WHERE id = v_comun) = 1000 THEN
    ok := ok || 'T1c producto común: +2 de stock y costo 1000'::text;
  ELSE falla := falla || format('T1c común stock %s (antes %s)', v_n, v_stock_comun); END IF;

  -- T2 anular esa factura: revierte el común, el envío sigue sin stock.
  PERFORM anular_factura_compra(v_fc, 'prueba docs/80');
  SELECT cantidad INTO v_n FROM stock_ubicaciones WHERE producto_id = v_comun AND ubicacion = 'local';
  IF v_n = v_stock_comun AND NOT EXISTS (SELECT 1 FROM stock_ubicaciones WHERE producto_id = v_envio AND cantidad <> 0) THEN
    ok := ok || 'T2 anulación: común vuelve, envío sigue en 0'::text;
  ELSE falla := falla || format('T2 común %s', v_n); END IF;

  -- T3 envío exento + contado no hace falta: exento, solo envío.
  v_fc := cargar_factura_compra(v_prov, 'factura', 'A', '9980', 'ZZ80-3', current_date, current_date, 'cuenta_corriente',
    jsonb_build_array(jsonb_build_object('producto_id', v_envio, 'descripcion', 'SERVICIO DE ENVIO', 'cantidad', 1, 'precio_unitario_sin_iva', 5000, 'iva_alicuota', 0)),
    p_iva_alicuota => 21);
  SELECT * INTO f FROM facturas_compra WHERE id = v_fc;
  IF f.total = 5000 AND f.iva = 0 THEN ok := ok || 'T3 envío exento: total 5000 sin IVA'::text;
  ELSE falla := falla || format('T3 total %s IVA %s', f.total, f.iva); END IF;

  -- T4 NC con devolución que incluye el envío: no pide stock del envío, resta el común.
  v_fc := cargar_factura_compra(v_prov, 'nota_credito', 'A', '9980', 'ZZ80-4', current_date, current_date, 'cuenta_corriente',
    jsonb_build_array(
      jsonb_build_object('producto_id', v_comun, 'descripcion', 'X', 'cantidad', 1, 'precio_unitario_sin_iva', 1000),
      jsonb_build_object('producto_id', v_envio, 'descripcion', 'SERVICIO DE ENVIO', 'cantidad', 1, 'precio_unitario_sin_iva', 8264.46)),
    p_iva_alicuota => 21, p_devuelve_mercaderia => true);
  SELECT cantidad INTO v_n FROM stock_ubicaciones WHERE producto_id = v_comun AND ubicacion = 'local';
  IF v_n = v_stock_comun - 1 AND NOT EXISTS (SELECT 1 FROM movimientos_stock WHERE producto_id = v_envio AND referencia_id = v_fc) THEN
    ok := ok || 'T4 NC con devolución: común −1, envío sin tocar'::text;
  ELSE falla := falla || format('T4 común %s', v_n); END IF;

  -- T5 vincular una línea libre al envío: sin stock ni costo; el plan dice que no aplica.
  v_fc := cargar_factura_compra(v_prov, 'factura', 'A', '9980', 'ZZ80-5', current_date, current_date, 'cuenta_corriente',
    jsonb_build_array(jsonb_build_object('producto_id', NULL, 'descripcion', 'FLETE', 'cantidad', 1, 'precio_unitario_sin_iva', 7000)),
    p_iva_alicuota => 21);
  SELECT id INTO v_item FROM facturas_compra_items WHERE factura_compra_id = v_fc;
  v_plan := plan_costo_vinculo_item(v_item, v_envio);
  PERFORM vincular_item_factura_compra(v_item, v_envio);
  SELECT * INTO p FROM productos WHERE id = v_envio;
  IF NOT (v_plan->>'aplica')::boolean AND (v_plan->>'no_inventariable')::boolean
     AND NOT EXISTS (SELECT 1 FROM movimientos_stock WHERE producto_id = v_envio AND referencia_id = v_fc)
     AND p.costo = 0 AND (SELECT producto_id FROM facturas_compra_items WHERE id = v_item) = v_envio THEN
    ok := ok || 'T5 vincular al envío: queda vinculado, sin stock ni costo'::text;
  ELSE falla := falla || format('T5 plan %s costo %s', v_plan, p.costo); END IF;

  -- T6 ajuste de stock / venta directa: la base lo rechaza.
  BEGIN
    INSERT INTO movimientos_stock (producto_id, ubicacion, tipo, cantidad, motivo, usuario_id, origen)
    VALUES (v_envio, 'local', 'ajuste', 5, 'Otro', v_admin, 'ajuste_manual');
    falla := falla || 'T6 aceptó un ajuste de stock'::text;
  EXCEPTION WHEN OTHERS THEN ok := ok || ('T6 ajuste rechazado: ' || left(SQLERRM, 60)); END;
  BEGIN
    INSERT INTO stock_ubicaciones (producto_id, ubicacion, cantidad) VALUES (v_envio, 'deposito', 3);
    falla := falla || 'T6b aceptó stock en depósito'::text;
  EXCEPTION WHEN OTHERS THEN ok := ok || 'T6b stock_ubicaciones rechaza stock'::text; END;

  -- T7 ficha / actualización masiva: costo, márgenes, precio y proveedor quedan como estaban;
  -- el nombre sí se puede cambiar. La marca no se cambia desde la app.
  UPDATE productos SET costo = 5000, margen_1 = 50, margen_2 = 10, precio_manual = 9999, proveedor_id = v_prov,
         stock_minimo = 4, nombre = 'SERVICIO DE ENVIO ZZ' WHERE id = v_envio;
  SELECT * INTO p FROM productos WHERE id = v_envio;
  IF p.costo = 0 AND p.margen_1 = 0 AND p.margen_2 = 0 AND p.precio_manual IS NULL AND p.proveedor_id IS NULL
     AND p.stock_minimo = 0 AND p.precio_venta = 0 AND p.nombre = 'SERVICIO DE ENVIO ZZ' THEN
    ok := ok || 'T7 edición: precio/costo/márgenes fijos, el nombre cambia'::text;
  ELSE falla := falla || format('T7 costo %s m %s/%s manual %s precio %s', p.costo, p.margen_1, p.margen_2, p.precio_manual, p.precio_venta); END IF;
  BEGIN
    UPDATE productos SET no_inventariable = false WHERE id = v_envio;
    falla := falla || 'T7b la app pudo sacar la marca'::text;
  EXCEPTION WHEN OTHERS THEN ok := ok || ('T7b marca: ' || left(SQLERRM, 50)); END;
  SELECT count(*) INTO v_n FROM productos_precios_historial WHERE producto_id = v_envio;
  IF v_n = v_hist_antes THEN ok := ok || 'T7c sin cambios en el historial de precios'::text;
  ELSE falla := falla || format('T7c historial %s → %s', v_hist_antes, v_n); END IF;

  -- T8 otro producto sigue igual: un admin le cambia el costo sin problema.
  UPDATE productos SET costo = 1234 WHERE id = v_comun;
  IF (SELECT costo FROM productos WHERE id = v_comun) = 1234 THEN ok := ok || 'T8 productos comunes sin cambios'::text;
  ELSE falla := falla || 'T8 el común no tomó el costo'::text; END IF;

  RAISE EXCEPTION 'RESULTADO: % OK, % FALLAS. OK: % | FALLAS: %',
    array_length(ok, 1), COALESCE(array_length(falla, 1), 0), array_to_string(ok, ' / '), array_to_string(falla, ' / ');
END;
$$;
