-- =====================================================================================
-- docs/81 — Proveedor en los listados de productos + Dashboard › Análisis ("Precios para revisar")
-- =====================================================================================
-- Pedido (2026-12-16):
--   1. Que en los listados de productos aparezcan marca y proveedor (el proveedor, en un color de
--      detalle). Incluye la card "Productos vendidos" del Dashboard y el Top, y una card nueva
--      "Top proveedores". Los productos sin proveedor no muestran nada (decisión de la dueña).
--   2. Una subpestaña "Análisis" en el Dashboard de Gestión con los productos viejos para
--      actualizarles precio: tanto para LIQUIDAR lo que no se mueve como para SUBIR lo que se vende
--      con un precio que quedó atrasado. 45 días por defecto.
--
-- Relevamiento (2026-12-16, prod): 3.154 productos activos; 1.184 con proveedor. Ventas desde el
-- 19/10. 2.222 con stock que nunca se vendieron; 2.012 con el precio manual de la carga inicial
-- (13/10) sin tocar.
--
-- Cambios:
--   A1. dashboard_ventas_por_producto: dos columnas más al final (proveedor_id, proveedor), el
--       proveedor ACTUAL del producto. Cambia el tipo de retorno → DROP + CREATE (mismo cuerpo).
--       Las versiones instaladas de Local leen las columnas por nombre: las nuevas no les molestan.
--   A1b. precios_cambiados (alerta de etiquetas, docs/67): mismas dos columnas al final.
--   A2. productos_precio_revisado: "Revisado, dejar el precio" (saca el producto de Análisis hasta
--       una fecha). Escritura solo por RPC de admin.
--   A3. analisis_precios_productos(): una fila por producto activo, inventariable y con stock > 0,
--       con las fechas que usa la pantalla (último cambio de precio, última venta) y las unidades
--       vendidas. Los umbrales (días) los aplica la app, así cambiarlos no vuelve a consultar.
--   A4. marcar_precio_revisado(ids, dias) / desmarcar con dias NULL.
--
-- "Venta" para la rotación: ventas no anuladas y no internas (estado_interno IS NULL, como el
-- Dashboard, docs/68 D8). Las devoluciones no corren la fecha de última venta.
-- "Último cambio de precio": productos_precios_historial (docs/67) — el alta cuenta como cambio,
-- así un producto nuevo no aparece como "precio viejo".
--
-- Orden: PARTE A (transacción, re-corrible) → apps (Gestión; la card de vendidos también en Local).
-- Pruebas: docs/81b (BEGIN … RAISE 'RESULTADO'; no deja nada).
-- =====================================================================================

-- ============================== PARTE A ==============================
BEGIN;

-- ── A0. Guarda: las funciones que se reemplazan son las relevadas el 2026-12-16 (o ya tienen proveedor) ──
DO $$
DECLARE v_r record;
BEGIN
  FOR v_r IN
    SELECT p.proname, md5(p.prosrc) AS md5, e.md5 AS esperado,
           pg_get_function_result(p.oid) LIKE '%proveedor%' AS ya
    FROM pg_proc p
    JOIN (VALUES ('dashboard_ventas_por_producto', 'b17722680f4b50a4e4453c599a1b382d'),
                 ('precios_cambiados', 'df9936280d4dc416d1e00c207e29f08d')) AS e(proname, md5)
      ON e.proname = p.proname
    WHERE p.pronamespace = 'public'::regnamespace
  LOOP
    IF NOT v_r.ya AND v_r.md5 <> v_r.esperado THEN
      RAISE EXCEPTION 'docs/81: % cambió en producción desde el relevamiento — regenerar la migración', v_r.proname;
    END IF;
  END LOOP;
END;
$$;

-- ── A1. Ventas por producto con proveedor ──
DROP FUNCTION IF EXISTS public.dashboard_ventas_por_producto(date, date, date, date);
CREATE FUNCTION public.dashboard_ventas_por_producto(p_desde date, p_hasta date, p_ant_desde date DEFAULT NULL::date, p_ant_hasta date DEFAULT NULL::date)
 RETURNS TABLE(producto_id uuid, nombre text, marca text, unidades numeric, importe numeric, stock_actual numeric, stock_minimo numeric, unidades_periodo_anterior numeric, importe_periodo_anterior numeric, proveedor_id uuid, proveedor text)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  WITH lim AS (
    SELECT p_desde AS d1, p_hasta AS h1,
           COALESCE(p_ant_desde, p_desde - (p_hasta - p_desde + 1)) AS d0,
           COALESCE(p_ant_hasta, p_desde - 1) AS h0
  ),
  rango AS (SELECT LEAST(d0, d1) AS desde, GREATEST(h0, h1) AS hasta FROM lim),
  vendidos AS (
    SELECT vi.producto_id,
           (v.created_at AT TIME ZONE 'America/Argentina/Buenos_Aires')::date AS dia,
           vi.cantidad,
           -- Prorrateo: la venta se cobró precio_cobrado (con descuento/recargo); cada ítem se lleva
           -- su parte según su importe de lista.
           COALESCE(vi.importe * v.precio_cobrado / NULLIF(SUM(vi.importe) OVER (PARTITION BY v.id), 0), 0) AS importe
    FROM ventas v
    JOIN venta_items vi ON vi.venta_id = v.id
    CROSS JOIN rango r
    WHERE v.estado <> 'anulada'
      AND v.estado_interno IS NULL  -- docs/68 (D8)
      AND v.created_at >= (r.desde::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires')
      AND v.created_at <  ((r.hasta + 1)::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires')
  ),
  devueltos AS (
    SELECT di.producto_id,
           d.fecha AS dia,
           CASE WHEN di.tipo = 'devuelto' THEN -di.cantidad ELSE di.cantidad END AS cantidad,
           CASE WHEN di.tipo = 'devuelto' THEN -1 ELSE 1 END * di.cantidad * di.precio_unitario AS importe
    FROM devoluciones d
    JOIN devolucion_items di ON di.devolucion_id = d.id
    CROSS JOIN rango r
    WHERE d.estado = 'activa' AND d.fecha BETWEEN r.desde AND r.hasta
      -- docs/68 (D8) + docs/74: lo devuelto, por el ticket de su línea; lo nuevo, fuera si algún ticket
      -- de la devolución es interno.
      AND NOT EXISTS (
        SELECT 1 FROM devolucion_tickets dt JOIN ventas vd ON vd.id = dt.venta_id
        WHERE dt.devolucion_id = d.id AND vd.estado_interno IS NOT NULL
          AND (di.tipo = 'nuevo' OR dt.venta_id = di.venta_id))
  ),
  movs AS (SELECT * FROM vendidos UNION ALL SELECT * FROM devueltos),
  por_producto AS (
    SELECT m.producto_id,
           SUM(m.cantidad) FILTER (WHERE m.dia BETWEEN l.d1 AND l.h1) AS unidades,
           SUM(m.importe)  FILTER (WHERE m.dia BETWEEN l.d1 AND l.h1) AS importe,
           SUM(m.cantidad) FILTER (WHERE m.dia BETWEEN l.d0 AND l.h0) AS unidades_ant,
           SUM(m.importe)  FILTER (WHERE m.dia BETWEEN l.d0 AND l.h0) AS importe_ant,
           bool_or(m.dia BETWEEN l.d1 AND l.h1) AS en_periodo
    FROM movs m CROSS JOIN lim l
    GROUP BY m.producto_id
  )
  SELECT pp.producto_id, p.nombre, p.marca,
         COALESCE(pp.unidades, 0), round(COALESCE(pp.importe, 0), 2),
         COALESCE((SELECT SUM(s.cantidad) FROM stock_ubicaciones s WHERE s.producto_id = pp.producto_id), 0),
         p.stock_minimo,
         COALESCE(pp.unidades_ant, 0), round(COALESCE(pp.importe_ant, 0), 2),
         p.proveedor_id, pr.razon_social  -- docs/81
  FROM por_producto pp
  JOIN productos p ON p.id = pp.producto_id
  LEFT JOIN proveedores pr ON pr.id = p.proveedor_id
  WHERE pp.en_periodo
  ORDER BY 5 DESC, 4 DESC, p.nombre;
$function$;

REVOKE ALL ON FUNCTION public.dashboard_ventas_por_producto(date, date, date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dashboard_ventas_por_producto(date, date, date, date) TO authenticated, service_role;

-- ── A1b. Cambios de precio / etiquetas con proveedor ──
DROP FUNCTION IF EXISTS public.precios_cambiados(boolean, timestamptz);
CREATE FUNCTION public.precios_cambiados(p_solo_pendientes boolean DEFAULT true, p_desde timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS TABLE(producto_id uuid, nombre text, marca text, codigo_barras text, codigo_interno text, fecha_cambio timestamp with time zone, precio_anterior numeric, precio_actual numeric, variacion_porcentaje numeric, origen text, pendiente boolean, marcado_por text, marcado_at timestamp with time zone, proveedor_id uuid, proveedor text)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  WITH lim AS (SELECT COALESCE(p_desde, now() - interval '30 days') AS desde),
  base AS (
    SELECT p.id, p.nombre, p.marca, p.codigo_barras, p.codigo_interno, p.precio_venta, p.created_at,
           e.precio_etiquetado, e.marcado_por, e.marcado_at,
           (p.estado = 'activo' AND p.precio_venta IS NOT NULL
            AND p.precio_venta IS DISTINCT FROM e.precio_etiquetado) AS pendiente,
           p.proveedor_id  -- docs/81
    FROM productos p
    LEFT JOIN productos_etiqueta e ON e.producto_id = p.id
  ),
  ult AS (
    SELECT DISTINCT ON (h.producto_id) h.producto_id, h.created_at, h.origen
    FROM productos_precios_historial h CROSS JOIN lim
    WHERE (p_solo_pendientes OR h.created_at >= lim.desde)
      AND NOT h.reconstruido  -- docs/70: las altas reconstruidas no son cambios para la alerta
    ORDER BY h.producto_id, h.created_at DESC, h.id DESC
  ),
  pri AS (
    SELECT DISTINCT ON (h.producto_id) h.producto_id, h.precio_anterior
    FROM productos_precios_historial h CROSS JOIN lim
    WHERE NOT p_solo_pendientes AND h.created_at >= lim.desde
      AND NOT h.reconstruido  -- docs/70
    ORDER BY h.producto_id, h.created_at, h.id
  )
  SELECT b.id, b.nombre, b.marca, b.codigo_barras, b.codigo_interno,
         COALESCE(u.created_at, b.created_at),
         ant.precio,
         b.precio_venta,
         CASE WHEN ant.precio > 0 THEN round((b.precio_venta - ant.precio) / ant.precio * 100, 1) END,
         COALESCE(u.origen, 'alta'),
         b.pendiente,
         pp.nombre,
         b.marcado_at,
         b.proveedor_id, pr.razon_social  -- docs/81
  FROM base b
  LEFT JOIN ult u ON u.producto_id = b.id
  LEFT JOIN pri ON pri.producto_id = b.id
  LEFT JOIN perfiles_publico pp ON pp.id = b.marcado_por
  LEFT JOIN proveedores pr ON pr.id = b.proveedor_id
  CROSS JOIN LATERAL (
    SELECT CASE WHEN p_solo_pendientes THEN b.precio_etiquetado ELSE pri.precio_anterior END AS precio
  ) ant
  WHERE CASE WHEN p_solo_pendientes THEN b.pendiente ELSE u.producto_id IS NOT NULL END
  ORDER BY 6 DESC, b.nombre;
$function$;

REVOKE ALL ON FUNCTION public.precios_cambiados(boolean, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.precios_cambiados(boolean, timestamptz) TO authenticated, service_role;

-- ── A2. "Revisado, dejar el precio" ──
CREATE TABLE IF NOT EXISTS public.productos_precio_revisado (
  producto_id uuid PRIMARY KEY REFERENCES public.productos(id) ON DELETE CASCADE,
  hasta date NOT NULL,             -- sale de Análisis hasta esta fecha (inclusive)
  usuario_id uuid REFERENCES public.perfiles(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.productos_precio_revisado IS
  'docs/81: productos que la dueña revisó en Dashboard › Análisis y decidió no cambiarles el precio, hasta una fecha.';

ALTER TABLE public.productos_precio_revisado ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS productos_precio_revisado_select ON public.productos_precio_revisado;
CREATE POLICY productos_precio_revisado_select ON public.productos_precio_revisado FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM perfiles WHERE perfiles.id = auth.uid() AND perfiles.rol = 'admin' AND perfiles.activo = true));
REVOKE ALL ON public.productos_precio_revisado FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.productos_precio_revisado TO authenticated;
GRANT ALL ON public.productos_precio_revisado TO service_role;

-- ── A3. Datos de Análisis ──
CREATE OR REPLACE FUNCTION public.analisis_precios_productos()
 RETURNS TABLE(
   producto_id uuid, nombre text, descripcion text, marca text, proveedor_id uuid, proveedor text,
   codigo text, stock numeric, precio_venta numeric, precio_manual boolean, costo numeric,
   alta timestamptz, ultimo_cambio_precio timestamptz, ultima_venta timestamptz,
   unidades_30 numeric, unidades_90 numeric, revisado_hasta date)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public'
AS $function$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM perfiles WHERE id = auth.uid() AND rol = 'admin' AND activo = true) THEN
    RAISE EXCEPTION 'Solo un administrador puede ver el análisis de precios';
  END IF;

  RETURN QUERY
  WITH st AS (
    SELECT s.producto_id, SUM(s.cantidad) AS stock FROM stock_ubicaciones s GROUP BY 1
  ),
  vt AS (
    SELECT vi.producto_id,
           MAX(v.created_at) AS ultima,
           SUM(vi.cantidad) FILTER (WHERE v.created_at >= now() - interval '30 days') AS u30,
           SUM(vi.cantidad) FILTER (WHERE v.created_at >= now() - interval '90 days') AS u90
    FROM venta_items vi
    JOIN ventas v ON v.id = vi.venta_id
    WHERE v.estado <> 'anulada' AND v.estado_interno IS NULL  -- docs/68 (D8)
    GROUP BY 1
  ),
  hp AS (
    SELECT h.producto_id, MAX(h.created_at) AS ultimo FROM productos_precios_historial h GROUP BY 1
  )
  SELECT p.id, p.nombre, p.descripcion, p.marca, p.proveedor_id, pr.razon_social,
         COALESCE(NULLIF(p.codigo_barras, ''), p.codigo_interno),
         st.stock, p.precio_venta, p.precio_manual IS NOT NULL, p.costo,
         p.created_at, COALESCE(hp.ultimo, p.created_at), vt.ultima,
         COALESCE(vt.u30, 0), COALESCE(vt.u90, 0),
         rv.hasta
  FROM productos p
  JOIN st ON st.producto_id = p.id AND st.stock > 0
  LEFT JOIN proveedores pr ON pr.id = p.proveedor_id
  LEFT JOIN vt ON vt.producto_id = p.id
  LEFT JOIN hp ON hp.producto_id = p.id
  LEFT JOIN productos_precio_revisado rv ON rv.producto_id = p.id
  WHERE p.estado = 'activo' AND NOT p.no_inventariable;
END;
$function$;

REVOKE ALL ON FUNCTION public.analisis_precios_productos() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.analisis_precios_productos() TO authenticated, service_role;

-- ── A4. Marcar / desmarcar revisado ──
-- p_dias NULL → desmarca. Devuelve cuántos productos tocó.
CREATE OR REPLACE FUNCTION public.marcar_precio_revisado(p_producto_ids uuid[], p_dias integer)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE v_count integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM perfiles WHERE id = auth.uid() AND rol = 'admin' AND activo = true) THEN
    RAISE EXCEPTION 'Solo un administrador puede marcar productos como revisados';
  END IF;
  IF p_producto_ids IS NULL OR cardinality(p_producto_ids) = 0 THEN
    RAISE EXCEPTION 'Elegí al menos un producto';
  END IF;

  IF p_dias IS NULL THEN
    DELETE FROM productos_precio_revisado WHERE producto_id = ANY(p_producto_ids);
  ELSE
    IF p_dias < 1 OR p_dias > 365 THEN
      RAISE EXCEPTION 'Los días tienen que estar entre 1 y 365';
    END IF;
    INSERT INTO productos_precio_revisado (producto_id, hasta, usuario_id)
    SELECT p.id, (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date + p_dias, auth.uid()
    FROM productos p WHERE p.id = ANY(p_producto_ids)
    ON CONFLICT (producto_id) DO UPDATE
      SET hasta = EXCLUDED.hasta, usuario_id = EXCLUDED.usuario_id, created_at = now();
  END IF;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$function$;

REVOKE ALL ON FUNCTION public.marcar_precio_revisado(uuid[], integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marcar_precio_revisado(uuid[], integer) TO authenticated, service_role;

COMMIT;
