-- =====================================================================================
-- docs/81b — Pruebas de docs/81 (proveedor en ventas por producto + Análisis de precios)
-- =====================================================================================
-- Se corre dentro de UNA transacción que nunca se confirma: el bloque termina SIEMPRE con
-- RAISE EXCEPTION 'RESULTADO: …' (todo vuelve atrás, también en producción).
-- Runner (en este orden):
--   BEGIN;
--   CREATE TEMP TABLE t81_antes AS
--     SELECT * FROM dashboard_ventas_por_producto(current_date - 60, current_date);   -- versión vieja
--   CREATE TEMP TABLE t81_pc_antes AS SELECT * FROM precios_cambiados(false);
--   CREATE TEMP TABLE t81_pp_antes AS SELECT * FROM precios_cambiados(true);
--   <docs/81 sin sus BEGIN/COMMIT>
--   <este archivo>
-- con  supabase db query --linked -f runner.sql < /dev/null
-- =====================================================================================
DO $$
DECLARE
  v_admin uuid := (SELECT id FROM perfiles WHERE nombre = 'Admin de prueba' AND activo);
  v_cajero uuid := (SELECT id FROM perfiles WHERE nombre = 'Cajero de prueba' AND activo);
  v_ids uuid[];
  v_n numeric;
  v_m numeric;
  r record;
  ok text[] := '{}';
  falla text[] := '{}';
BEGIN
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);

  -- T1 ventas por producto: mismas filas y números que antes, más el proveedor actual.
  CREATE TEMP TABLE t81_despues ON COMMIT DROP AS
    SELECT * FROM dashboard_ventas_por_producto(current_date - 60, current_date);
  SELECT count(*) INTO v_n FROM t81_antes;
  SELECT count(*) INTO v_m FROM t81_despues;
  IF v_n > 0 AND v_n = v_m AND NOT EXISTS (
       SELECT producto_id, nombre, marca, unidades, importe, stock_actual, stock_minimo, unidades_periodo_anterior, importe_periodo_anterior FROM t81_antes
       EXCEPT
       SELECT producto_id, nombre, marca, unidades, importe, stock_actual, stock_minimo, unidades_periodo_anterior, importe_periodo_anterior FROM t81_despues) THEN
    ok := ok || format('T1a %s filas idénticas a la versión anterior', v_n);
  ELSE falla := falla || format('T1a filas antes %s / después %s o con diferencias', v_n, v_m); END IF;

  SELECT count(*) INTO v_n FROM t81_despues d JOIN productos p ON p.id = d.producto_id
  LEFT JOIN proveedores pr ON pr.id = p.proveedor_id
  WHERE d.proveedor_id IS DISTINCT FROM p.proveedor_id OR d.proveedor IS DISTINCT FROM pr.razon_social;
  SELECT count(*) INTO v_m FROM t81_despues WHERE proveedor IS NOT NULL;
  IF v_n = 0 AND v_m > 0 THEN ok := ok || format('T1b proveedor correcto (%s filas con proveedor)', v_m);
  ELSE falla := falla || format('T1b %s filas con proveedor distinto (con proveedor: %s)', v_n, v_m); END IF;

  -- T1c precios_cambiados: mismas filas que antes (pendientes y últimos 30 días), con proveedor.
  SELECT count(*) INTO v_n FROM (
    SELECT producto_id, nombre, marca, codigo_barras, codigo_interno, fecha_cambio, precio_anterior, precio_actual, variacion_porcentaje, origen, pendiente, marcado_por, marcado_at FROM t81_pc_antes
    EXCEPT SELECT producto_id, nombre, marca, codigo_barras, codigo_interno, fecha_cambio, precio_anterior, precio_actual, variacion_porcentaje, origen, pendiente, marcado_por, marcado_at FROM precios_cambiados(false)) z;
  SELECT v_n + count(*) INTO v_n FROM (
    SELECT producto_id, nombre, marca, codigo_barras, codigo_interno, fecha_cambio, precio_anterior, precio_actual, variacion_porcentaje, origen, pendiente, marcado_por, marcado_at FROM t81_pp_antes
    EXCEPT SELECT producto_id, nombre, marca, codigo_barras, codigo_interno, fecha_cambio, precio_anterior, precio_actual, variacion_porcentaje, origen, pendiente, marcado_por, marcado_at FROM precios_cambiados(true)) z;
  SELECT count(*) INTO v_m FROM precios_cambiados(false) c JOIN productos p ON p.id = c.producto_id
  LEFT JOIN proveedores pr ON pr.id = p.proveedor_id
  WHERE c.proveedor IS DISTINCT FROM pr.razon_social;
  IF v_n = 0 AND v_m = 0
     AND (SELECT count(*) FROM t81_pc_antes) = (SELECT count(*) FROM precios_cambiados(false))
     AND (SELECT count(*) FROM t81_pp_antes) = (SELECT count(*) FROM precios_cambiados(true)) THEN
    ok := ok || format('T1c precios_cambiados igual (%s / %s filas) + proveedor', (SELECT count(*) FROM t81_pc_antes), (SELECT count(*) FROM t81_pp_antes));
  ELSE falla := falla || format('T1c precios_cambiados: %s diferencias, %s proveedores mal', v_n, v_m); END IF;

  -- T2 análisis: un producto por activo, inventariable y con stock > 0.
  CREATE TEMP TABLE t81_an ON COMMIT DROP AS SELECT * FROM analisis_precios_productos();
  SELECT count(*) INTO v_n FROM t81_an;
  SELECT count(*) INTO v_m FROM productos p
  WHERE p.estado = 'activo' AND NOT p.no_inventariable
    AND (SELECT SUM(cantidad) FROM stock_ubicaciones s WHERE s.producto_id = p.id) > 0;
  IF v_n = v_m AND v_n > 0 AND (SELECT count(DISTINCT producto_id) FROM t81_an) = v_n THEN
    ok := ok || format('T2a %s productos (activos, con stock)', v_n);
  ELSE falla := falla || format('T2a análisis %s vs esperado %s', v_n, v_m); END IF;

  IF NOT EXISTS (SELECT 1 FROM t81_an WHERE stock <= 0 OR ultimo_cambio_precio IS NULL OR alta IS NULL) THEN
    ok := ok || 'T2b sin stock ≤ 0 ni fechas vacías'::text;
  ELSE falla := falla || 'T2b hay stock ≤ 0 o fechas vacías'::text; END IF;

  -- Última venta y unidades contra un cálculo independiente (ventas reales, no anuladas ni internas).
  SELECT count(*) INTO v_n FROM t81_an a
  LEFT JOIN LATERAL (
    SELECT MAX(v.created_at) AS ultima,
           COALESCE(SUM(vi.cantidad) FILTER (WHERE v.created_at >= now() - interval '90 days'), 0) AS u90
    FROM venta_items vi JOIN ventas v ON v.id = vi.venta_id
    WHERE vi.producto_id = a.producto_id AND v.estado <> 'anulada' AND v.estado_interno IS NULL) x ON true
  WHERE a.ultima_venta IS DISTINCT FROM x.ultima OR a.unidades_90 <> x.u90;
  IF v_n = 0 THEN ok := ok || 'T2c última venta y unidades 90 d coinciden'::text;
  ELSE falla := falla || format('T2c %s productos con última venta/unidades distintas', v_n); END IF;

  SELECT count(*) INTO v_n FROM t81_an a
  WHERE a.ultimo_cambio_precio <> COALESCE((SELECT MAX(created_at) FROM productos_precios_historial h WHERE h.producto_id = a.producto_id), a.alta);
  IF v_n = 0 THEN ok := ok || 'T2d último cambio de precio = historial'::text;
  ELSE falla := falla || format('T2d %s con fecha de precio distinta', v_n); END IF;

  -- T3 un cajero no puede ver el análisis.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_cajero, 'role', 'authenticated')::text, true);
  BEGIN
    PERFORM * FROM analisis_precios_productos();
    falla := falla || 'T3 el cajero vio el análisis'::text;
  EXCEPTION WHEN OTHERS THEN ok := ok || 'T3 cajero rechazado en análisis'::text; END;

  -- T4 marcar / desmarcar revisado.
  SELECT array_agg(producto_id) INTO v_ids FROM (SELECT producto_id FROM t81_an ORDER BY nombre LIMIT 2) z;
  BEGIN
    PERFORM marcar_precio_revisado(v_ids, 60);
    falla := falla || 'T4a el cajero pudo marcar revisado'::text;
  EXCEPTION WHEN OTHERS THEN ok := ok || 'T4a cajero rechazado al marcar'::text; END;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  -- Cada llamada en su propia sentencia: dentro de una misma consulta no se ven sus cambios.
  v_n := marcar_precio_revisado(v_ids, 60);
  IF v_n = 2
     AND (SELECT count(*) FROM analisis_precios_productos() a
          WHERE a.producto_id = ANY(v_ids)
            AND a.revisado_hasta = (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date + 60) = 2 THEN
    ok := ok || 'T4b marcados 2 hasta hoy + 60'::text;
  ELSE falla := falla || 'T4b marcar no dejó la fecha esperada'::text; END IF;

  v_n := marcar_precio_revisado(v_ids, 30);
  IF v_n = 2
     AND (SELECT count(*) FROM productos_precio_revisado WHERE producto_id = ANY(v_ids)) = 2
     AND (SELECT min(hasta) FROM productos_precio_revisado WHERE producto_id = ANY(v_ids))
         = (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date + 30 THEN
    ok := ok || 'T4c re-marcar actualiza la fecha (sin duplicar)'::text;
  ELSE falla := falla || 'T4c re-marcar'::text; END IF;

  BEGIN
    PERFORM marcar_precio_revisado(v_ids, 0);
    falla := falla || 'T4d aceptó 0 días'::text;
  EXCEPTION WHEN OTHERS THEN ok := ok || 'T4d 0 días rechazado'::text; END;

  v_n := marcar_precio_revisado(v_ids, NULL);
  IF v_n = 2
     AND NOT EXISTS (SELECT 1 FROM productos_precio_revisado WHERE producto_id = ANY(v_ids)) THEN
    ok := ok || 'T4e desmarcar borra'::text;
  ELSE falla := falla || 'T4e desmarcar'::text; END IF;

  -- T5 permisos de la tabla: authenticated solo SELECT.
  IF has_table_privilege('authenticated', 'public.productos_precio_revisado', 'SELECT')
     AND NOT has_table_privilege('authenticated', 'public.productos_precio_revisado', 'INSERT')
     AND NOT has_table_privilege('authenticated', 'public.productos_precio_revisado', 'UPDATE')
     AND NOT has_table_privilege('authenticated', 'public.productos_precio_revisado', 'DELETE')
     AND NOT has_table_privilege('anon', 'public.productos_precio_revisado', 'SELECT')
     AND NOT has_function_privilege('anon', 'public.analisis_precios_productos()', 'EXECUTE')
     AND NOT has_function_privilege('anon', 'public.dashboard_ventas_por_producto(date, date, date, date)', 'EXECUTE')
     AND has_function_privilege('authenticated', 'public.dashboard_ventas_por_producto(date, date, date, date)', 'EXECUTE')
     AND NOT has_function_privilege('anon', 'public.precios_cambiados(boolean, timestamptz)', 'EXECUTE')
     AND has_function_privilege('authenticated', 'public.precios_cambiados(boolean, timestamptz)', 'EXECUTE') THEN
    ok := ok || 'T5 permisos (solo lectura, sin anon)'::text;
  ELSE falla := falla || 'T5 permisos'::text; END IF;

  RAISE EXCEPTION 'RESULTADO: % OK, % FALLAS. OK: % | FALLAS: %',
    array_length(ok, 1), COALESCE(array_length(falla, 1), 0), array_to_string(ok, ' / '), array_to_string(falla, ' / ');
END;
$$;
