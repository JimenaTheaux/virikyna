-- =====================================================================================
-- docs/80 — Producto "solo para facturas" (no inventariable): SERVICIO DE ENVIO
-- =====================================================================================
-- Pedido (2026-12-11): algunas facturas de proveedores traen el envío facturado (con IVA o exento
-- según el comprobante). Se creó el producto SERVICIO DE ENVIO para cargarlo como una línea más,
-- pero una línea con producto suma stock y le pone costo, márgenes y precio de venta: la factura
-- 01629 (10/12) le sumó 1 de stock y le dio precio $24.000; a mano se volvió a 0, el stock quedó en 1.
--
-- Modelo:
--   · productos.no_inventariable (default false). Por ahora SOLO SERVICIO DE ENVIO (decisión de la
--     dueña: si aparece otro ítem así, se marca con otra migración). Las apps no ofrecen cambiarlo
--     y la base solo deja cambiarlo desde SQL (auth.uid() nulo).
--   · Factura de compra (cargar_factura_compra, también contado, que delega): la línea se guarda con
--     su producto y su IVA, pero no suma stock (ni lo resta una NC con devolución) y no toca costo,
--     proveedor, márgenes ni precio. vincular_item_factura_compra / plan_costo_vinculo_item, igual.
--   · Red en la base: movimientos_stock y stock_ubicaciones no aceptan stock de un producto así
--     (cubre ventas, ajustes, reversiones); productos le mantiene costo, márgenes, precio manual,
--     proveedor y stock mínimo aunque alguien los mande (ficha, actualización masiva).
--   · anular_factura_compra no cambia: revierte lo que el comprobante movió (movimientos_stock), y
--     estas líneas no mueven nada. Para la 01629 la corrección va con referencia a esa factura, así
--     su neto queda en 0 y anularla no intenta tocar el stock del envío.
--   · Ventas lo oculta del buscador (apps); la alerta de precios no lo trae porque su etiqueta ya
--     está marcada en $0 y el precio no puede cambiar.
--
-- Orden: PARTE A (transacción, re-corrible) → apps (Local, Gestión, Inventario).
-- Pruebas: docs/80b (BEGIN … RAISE 'RESULTADO'; no deja nada).
-- =====================================================================================

-- ============================== PARTE A ==============================
BEGIN;

-- ── A1. Columna ──
ALTER TABLE public.productos ADD COLUMN IF NOT EXISTS no_inventariable BOOLEAN NOT NULL DEFAULT false;
COMMENT ON COLUMN public.productos.no_inventariable IS
  'docs/80: solo para facturas de compra (ej. SERVICIO DE ENVIO): sin stock, costo, márgenes ni precio. No se vende.';

-- ── A2. Funciones de compra ──
CREATE OR REPLACE FUNCTION public.cargar_factura_compra(p_proveedor_id uuid, p_tipo_comprobante tipo_comprobante_compra, p_letra letra_comprobante_compra, p_punto_venta text, p_numero_comprobante text, p_fecha_comprobante date, p_fecha_fiscal date, p_forma_pago forma_pago_compra, p_items jsonb, p_copiada_de_id uuid DEFAULT NULL::uuid, p_iva_alicuota numeric DEFAULT 21, p_tipo_compra text DEFAULT 'articulos'::text, p_borrador_id uuid DEFAULT NULL::uuid, p_devuelve_mercaderia boolean DEFAULT false, p_ajuste_redondeo numeric DEFAULT 0)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_factura_id UUID;
  v_item JSONB;
  v_orden INTEGER;           -- docs/72
  v_precio_total_sin_iva NUMERIC;
  v_total_sin_iva NUMERIC := 0;
  v_iva NUMERIC;
  v_alicuota_cabecera NUMERIC;  -- docs/79
  v_total NUMERIC;
  v_ajuste NUMERIC := ROUND(COALESCE(p_ajuste_redondeo, 0), 2);  -- docs/71
  v_producto_id UUID;
  v_producto_proveedor_id UUID;
  v_actualiza_costo BOOLEAN := p_tipo_comprobante NOT IN ('nota_credito', 'nota_debito');
  v_row RECORD;
  v_costo_actual NUMERIC;
  v_costo_nuevo NUMERIC;
  v_costo_linea NUMERIC;     -- docs/45
  v_cambia_proveedor BOOLEAN;
  v_hereda_margen BOOLEAN;   -- docs/78
  v_margen_1_actual NUMERIC; -- docs/78
  v_margen_2_actual NUMERIC; -- docs/78
  v_precio_manual NUMERIC;   -- docs/34
  v_pone_costo BOOLEAN;      -- docs/34
  v_nc BOOLEAN := p_tipo_comprobante = 'nota_credito';             -- docs/55
  v_devuelve BOOLEAN := COALESCE(p_devuelve_mercaderia, false);    -- docs/55
  v_falta TEXT;                                                    -- docs/55
  v_no_inv BOOLEAN;                                                -- docs/80
BEGIN
  IF NOT EXISTS (SELECT 1 FROM perfiles WHERE id = auth.uid() AND activo = true) THEN
    RAISE EXCEPTION 'Usuario no autorizado';
  END IF;

  -- docs/54: confirmar un borrador lo elimina en la misma transacción. Va primero: si dos personas
  -- confirman el mismo borrador a la vez, la segunda espera el lock de la fila, no la encuentra y
  -- no se carga la factura dos veces. Si algo de abajo falla, el borrador vuelve con el ROLLBACK.
  IF p_borrador_id IS NOT NULL THEN
    DELETE FROM borradores WHERE id = p_borrador_id AND tipo = 'factura_compra';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'El borrador ya no existe: otro usuario lo confirmó o lo eliminó';
    END IF;
  END IF;

  -- docs/45: solo 21 o exento. El CHECK de la tabla también lo frena; esto da un mensaje legible.
  IF p_iva_alicuota IS NULL OR p_iva_alicuota NOT IN (0, 21) THEN
    RAISE EXCEPTION 'Alícuota de IVA inválida: tiene que ser 21 %% o exento (0)';
  END IF;
  -- docs/79: IVA por ítem. Sin "iva_alicuota" en el ítem (apps viejas) vale la del comprobante.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_items) AS i
             WHERE NULLIF(i->>'iva_alicuota', '') IS NOT NULL
               AND (i->>'iva_alicuota')::NUMERIC NOT IN (0, 21)) THEN
    RAISE EXCEPTION 'Alícuota de IVA inválida en un ítem: tiene que ser 21 %% o exento (0)';
  END IF;

  -- docs/53: tipo de compra válido; en servicios ningún ítem lleva producto y la cantidad es 1.
  -- Sin esto, un payload armado a mano con producto_id movería stock y costo desde un servicio.
  IF p_tipo_compra IS NULL OR p_tipo_compra NOT IN ('articulos', 'servicios') THEN
    RAISE EXCEPTION 'Tipo de compra inválido: tiene que ser artículos o servicios';
  END IF;
  IF p_tipo_compra = 'servicios' THEN
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_items) AS i WHERE NULLIF(i->>'producto_id', '') IS NOT NULL) THEN
      RAISE EXCEPTION 'Una factura de servicios no lleva productos del inventario';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_items) AS i WHERE (i->>'cantidad')::NUMERIC IS DISTINCT FROM 1) THEN
      RAISE EXCEPTION 'En una factura de servicios cada ítem va con cantidad 1';
    END IF;
  END IF;

  -- docs/55: devolución de mercadería, solo en una NC de artículos. Tiene que alcanzar el stock de
  -- cada producto en el depósito de su ítem (sumando ítems repetidos). Las filas se bloquean antes
  -- de mirar, así dos devoluciones a la vez no dejan el stock en negativo.
  IF v_devuelve AND (NOT v_nc OR p_tipo_compra <> 'articulos') THEN
    RAISE EXCEPTION 'La devolución de mercadería es solo para notas de crédito de artículos';
  END IF;
  IF v_devuelve THEN
    PERFORM 1 FROM stock_ubicaciones s
    WHERE (s.producto_id, s.ubicacion) IN (
      SELECT NULLIF(i->>'producto_id', '')::UUID, COALESCE((i->>'ubicacion')::ubicacion_stock, 'local')
      FROM jsonb_array_elements(p_items) AS i WHERE NULLIF(i->>'producto_id', '') IS NOT NULL)
    FOR UPDATE;

    SELECT string_agg(format('%s (%s): hay %s, se devuelven %s', p.nombre,
             CASE WHEN x.ubicacion = 'deposito' THEN 'depósito' ELSE 'local' END,
             trim_scale(COALESCE(s.cantidad, 0)), trim_scale(x.pedida)), '; ' ORDER BY p.nombre)
    INTO v_falta
    FROM (
      SELECT NULLIF(i->>'producto_id', '')::UUID AS producto_id,
             COALESCE((i->>'ubicacion')::ubicacion_stock, 'local') AS ubicacion,
             SUM((i->>'cantidad')::NUMERIC) AS pedida
      FROM jsonb_array_elements(p_items) AS i
      WHERE NULLIF(i->>'producto_id', '') IS NOT NULL
      GROUP BY 1, 2
    ) x
    JOIN productos p ON p.id = x.producto_id AND NOT p.no_inventariable  -- docs/80: no lleva stock
    LEFT JOIN stock_ubicaciones s ON s.producto_id = x.producto_id AND s.ubicacion = x.ubicacion
    WHERE COALESCE(s.cantidad, 0) < x.pedida;

    IF v_falta IS NOT NULL THEN
      RAISE EXCEPTION 'No alcanza el stock para devolver: %', v_falta;
    END IF;
  END IF;

  -- docs/33: la FK ya lo garantiza; esto da un mensaje legible en vez del error de constraint.
  IF p_copiada_de_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM facturas_compra WHERE id = p_copiada_de_id) THEN
    RAISE EXCEPTION 'La factura que se quiso copiar no existe';
  END IF;

  -- docs/71 (D5): suma de las líneas YA redondeadas, igual que la pantalla y que precio_total_sin_iva.
  SELECT COALESCE(SUM(ROUND((i->>'cantidad')::NUMERIC * (i->>'precio_unitario_sin_iva')::NUMERIC
           * (1 - COALESCE((i->>'descuento_porcentaje')::NUMERIC,0)/100.0), 2)), 0)
  INTO v_total_sin_iva
  FROM jsonb_array_elements(p_items) AS i;

  -- docs/79: IVA por alícuota sobre la suma de sus líneas (neto gravado × 21 %, redondeado una vez);
  -- las exentas no suman IVA. Todo en una alícuota da lo mismo que antes (docs/45).
  SELECT COALESCE(SUM(ROUND(x.base * x.alicuota / 100, 2)), 0), COALESCE(MAX(x.alicuota), p_iva_alicuota)
  INTO v_iva, v_alicuota_cabecera
  FROM (
    SELECT COALESCE(NULLIF(i->>'iva_alicuota', '')::NUMERIC, p_iva_alicuota) AS alicuota,
           SUM(ROUND((i->>'cantidad')::NUMERIC * (i->>'precio_unitario_sin_iva')::NUMERIC
               * (1 - COALESCE((i->>'descuento_porcentaje')::NUMERIC,0)/100.0), 2)) AS base
    FROM jsonb_array_elements(p_items) AS i
    GROUP BY 1
  ) x;
  v_total := v_total_sin_iva + v_iva + v_ajuste;               -- docs/71: + ajuste, fuera del IVA

  IF v_total < 0 THEN
    RAISE EXCEPTION 'El total del comprobante no puede quedar negativo: el ajuste por redondeo (%) es mayor que el total (%)',
      formato_pesos(v_ajuste), formato_pesos(v_total_sin_iva + v_iva);
  END IF;

  INSERT INTO facturas_compra (proveedor_id, tipo_comprobante, letra, punto_venta, numero_comprobante,
         fecha_comprobante, fecha_fiscal, forma_pago, total_sin_iva, iva, total, usuario_id, copiada_de_id,
         iva_alicuota,  -- docs/45
         tipo_compra,   -- docs/53
         devuelve_mercaderia,  -- docs/55
         ajuste_redondeo)      -- docs/71
  VALUES (p_proveedor_id, p_tipo_comprobante, p_letra, p_punto_venta, p_numero_comprobante,
         p_fecha_comprobante, p_fecha_fiscal, p_forma_pago, v_total_sin_iva, v_iva, v_total, auth.uid(), p_copiada_de_id,
         v_alicuota_cabecera,  -- docs/79: 21 si algún ítem lleva IVA
         p_tipo_compra,
         v_devuelve,
         v_ajuste)
  RETURNING id INTO v_factura_id;

  -- Ítems y stock, línea por línea (igual que docs/13). docs/72: con su posición en p_items.
  FOR v_item, v_orden IN SELECT t.i, t.ord FROM jsonb_array_elements(p_items) WITH ORDINALITY AS t(i, ord)
  LOOP
    v_precio_total_sin_iva := ROUND((v_item->>'cantidad')::NUMERIC * (v_item->>'precio_unitario_sin_iva')::NUMERIC
                              * (1 - COALESCE((v_item->>'descuento_porcentaje')::NUMERIC,0)/100.0), 2);

    INSERT INTO facturas_compra_items (factura_compra_id, producto_id, descripcion, cantidad,
           precio_unitario_sin_iva, descuento_porcentaje, precio_total_sin_iva, ubicacion,
           orden,         -- docs/72
           iva_alicuota)  -- docs/79
    VALUES (v_factura_id, NULLIF(v_item->>'producto_id','')::UUID, v_item->>'descripcion',
           (v_item->>'cantidad')::NUMERIC, (v_item->>'precio_unitario_sin_iva')::NUMERIC,
           COALESCE((v_item->>'descuento_porcentaje')::NUMERIC,0), v_precio_total_sin_iva,
           COALESCE((v_item->>'ubicacion')::ubicacion_stock, 'local'),
           v_orden,
           COALESCE(NULLIF(v_item->>'iva_alicuota', '')::NUMERIC, p_iva_alicuota));

    v_producto_id := NULLIF(v_item->>'producto_id','')::UUID;

    -- docs/55: una NC no suma stock nunca (antes sumaba como una compra). Con devolución de
    -- mercadería, resta lo devuelto (ajuste con referencia a la NC, igual que las devoluciones de
    -- venta de docs/24: el Historial no lo ofrece revertir suelto, se revierte anulando la NC).
    -- docs/80: un producto solo para facturas (ej. SERVICIO DE ENVIO) queda en la línea, sin stock.
    v_no_inv := v_producto_id IS NOT NULL
                AND EXISTS (SELECT 1 FROM productos WHERE id = v_producto_id AND no_inventariable);

    IF v_producto_id IS NOT NULL AND NOT v_no_inv AND NOT v_nc THEN
      INSERT INTO movimientos_stock (producto_id, ubicacion, tipo, cantidad, referencia_id, usuario_id, origen)  -- docs/70: origen
      VALUES (v_producto_id, COALESCE((v_item->>'ubicacion')::ubicacion_stock,'local'),
             'compra', (v_item->>'cantidad')::NUMERIC, v_factura_id, auth.uid(), 'compra');

      INSERT INTO stock_ubicaciones (producto_id, ubicacion, cantidad)
      VALUES (v_producto_id, COALESCE((v_item->>'ubicacion')::ubicacion_stock,'local'), (v_item->>'cantidad')::NUMERIC)
      ON CONFLICT (producto_id, ubicacion)
      DO UPDATE SET cantidad = stock_ubicaciones.cantidad + (v_item->>'cantidad')::NUMERIC;
    ELSIF v_producto_id IS NOT NULL AND NOT v_no_inv AND v_devuelve THEN
      INSERT INTO movimientos_stock (producto_id, ubicacion, tipo, cantidad, motivo, referencia_id, usuario_id, origen)  -- docs/70: origen
      VALUES (v_producto_id, COALESCE((v_item->>'ubicacion')::ubicacion_stock,'local'), 'ajuste',
             -1 * (v_item->>'cantidad')::NUMERIC,
             'Devolucion a proveedor: NC ' || COALESCE(NULLIF(btrim(p_numero_comprobante), ''), 'sin numero'),
             v_factura_id, auth.uid(), 'devolucion_proveedor');

      UPDATE stock_ubicaciones SET cantidad = cantidad - (v_item->>'cantidad')::NUMERIC
      WHERE producto_id = v_producto_id AND ubicacion = COALESCE((v_item->>'ubicacion')::ubicacion_stock,'local');
    END IF;
  END LOOP;

  PERFORM set_config('virikyna.origen_precio', 'factura', true);  -- docs/67
  -- Producto: proveedor/márgenes (docs/13) + costo. Una pasada por producto, con el precio de su
  -- ÚLTIMA línea en la factura (DISTINCT ON + ORDER BY ord DESC).
  FOR v_row IN
    SELECT DISTINCT ON (x.producto_id) x.producto_id, x.precio, x.descuento
    FROM (
      SELECT NULLIF(t.i->>'producto_id','')::UUID AS producto_id,
             (t.i->>'precio_unitario_sin_iva')::NUMERIC AS precio,
             COALESCE((t.i->>'descuento_porcentaje')::NUMERIC, 0) AS descuento,  -- docs/45
             t.ord
      FROM jsonb_array_elements(p_items) WITH ORDINALITY AS t(i, ord)
    ) x
    WHERE x.producto_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM productos pn WHERE pn.id = x.producto_id AND pn.no_inventariable)  -- docs/80
      AND NOT v_nc  -- docs/55: una NC nunca toca costo, proveedor ni márgenes
    ORDER BY x.producto_id, x.ord DESC
  LOOP
    SELECT proveedor_id, costo, precio_manual, margen_1, margen_2  -- docs/34, docs/78
    INTO v_producto_proveedor_id, v_costo_actual, v_precio_manual, v_margen_1_actual, v_margen_2_actual
    FROM productos WHERE id = v_row.producto_id FOR UPDATE;

    -- docs/45: el costo es el precio unitario sin IVA con el descuento de la línea ya aplicado.
    v_costo_linea := ROUND(v_row.precio * (1 - v_row.descuento / 100.0), 2);

    -- Producto sin proveedor (null): IS DISTINCT FROM da true → toma proveedor y márgenes default.
    v_cambia_proveedor := v_producto_proveedor_id IS DISTINCT FROM p_proveedor_id;
    -- docs/78: red de seguridad. Un producto con márgenes 0/0 (nunca se los pusieron: carga inicial,
    -- o se le asignó el proveedor editando la ficha) toma los default del proveedor de la factura
    -- aunque ya sea de ese proveedor. Márgenes puestos a mano (≠ 0/0) se respetan.
    v_hereda_margen := v_cambia_proveedor OR (
      v_margen_1_actual = 0 AND v_margen_2_actual = 0
      AND EXISTS (SELECT 1 FROM proveedores WHERE id = p_proveedor_id
                  AND (margen_1_default <> 0 OR margen_2_default <> 0)));
    -- docs/34: la factura le pone costo (no NC/ND, costo > 0). Desde ahí el precio sale de la fórmula.
    v_pone_costo := v_actualiza_costo AND v_costo_linea > 0;  -- docs/45: costo con descuento
    v_costo_nuevo := CASE WHEN v_pone_costo
                          THEN v_costo_linea ELSE v_costo_actual END;

    IF v_hereda_margen OR v_costo_nuevo IS DISTINCT FROM v_costo_actual
       OR (v_pone_costo AND v_precio_manual IS NOT NULL) THEN  -- docs/34
      IF v_hereda_margen THEN
        PERFORM set_config('virikyna.margen_auto_herencia', 'true', true);
      END IF;

      UPDATE productos
      SET proveedor_id = p_proveedor_id,
          margen_1 = CASE WHEN v_hereda_margen
                          THEN (SELECT margen_1_default FROM proveedores WHERE id = p_proveedor_id)
                          ELSE margen_1 END,
          margen_2 = CASE WHEN v_hereda_margen
                          THEN (SELECT margen_2_default FROM proveedores WHERE id = p_proveedor_id)
                          ELSE margen_2 END,
          costo = v_costo_nuevo,
          precio_manual = CASE WHEN v_pone_costo THEN NULL ELSE precio_manual END,  -- docs/34
          updated_at = now()
      WHERE id = v_row.producto_id;

      IF v_hereda_margen THEN
        PERFORM set_config('virikyna.margen_auto_herencia', 'false', true);
      END IF;
    END IF;
  END LOOP;
  PERFORM set_config('virikyna.origen_precio', '', true);  -- docs/67

  RETURN v_factura_id;
END;
$function$;
CREATE OR REPLACE FUNCTION public.vincular_item_factura_compra(p_item_id uuid, p_producto_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_item facturas_compra_items%ROWTYPE;
  v_anulada BOOLEAN;
  v_tipo_compra TEXT;  -- docs/53
  v_tipo_comprobante tipo_comprobante_compra;  -- docs/55
  v_nombre TEXT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM perfiles WHERE id = auth.uid() AND rol = 'admin' AND activo = true) THEN
    RAISE EXCEPTION 'Solo un administrador puede vincular un ítem de una factura ya cargada';
  END IF;

  -- FOR UPDATE: dos vínculos simultáneos del mismo ítem sumarían el stock dos veces.
  SELECT * INTO v_item FROM facturas_compra_items WHERE id = p_item_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Ítem de factura no encontrado';
  END IF;
  IF v_item.producto_id IS NOT NULL THEN
    RAISE EXCEPTION 'Este ítem ya está vinculado a un producto';
  END IF;

  SELECT anulada, tipo_compra, tipo_comprobante INTO v_anulada, v_tipo_compra, v_tipo_comprobante
  FROM facturas_compra WHERE id = v_item.factura_compra_id;
  IF v_anulada THEN
    RAISE EXCEPTION 'El comprobante está anulado: no se le suma stock';
  END IF;
  -- docs/53: un servicio no es mercadería, no se vincula ni suma stock.
  IF v_tipo_compra = 'servicios' THEN
    RAISE EXCEPTION 'Es una factura de servicios: sus ítems no se vinculan a productos';
  END IF;
  -- docs/55: vincular suma stock como una compra; en una nota de crédito no corresponde.
  IF v_tipo_comprobante = 'nota_credito' THEN
    RAISE EXCEPTION 'Es una nota de crédito: sus ítems no se vinculan a productos';
  END IF;

  SELECT nombre INTO v_nombre FROM productos WHERE id = p_producto_id AND estado = 'activo';
  IF v_nombre IS NULL THEN
    RAISE EXCEPTION 'El producto no existe o está inactivo';
  END IF;

  -- Igual que un ítem vinculado al cargar: la descripción es la copia del nombre del producto.
  UPDATE facturas_compra_items SET producto_id = p_producto_id, descripcion = v_nombre WHERE id = p_item_id;

  -- docs/80: un producto solo para facturas se vincula sin sumar stock ni tocar costo/márgenes.
  IF EXISTS (SELECT 1 FROM productos WHERE id = p_producto_id AND no_inventariable) THEN
    RETURN;
  END IF;

  -- Mismo par de escrituras que cargar_factura_compra para un ítem vinculado.
  INSERT INTO movimientos_stock (producto_id, ubicacion, tipo, cantidad, motivo, referencia_id, usuario_id, origen)  -- docs/70: origen
  VALUES (p_producto_id, v_item.ubicacion, 'compra', v_item.cantidad,
          'Ítem de factura vinculado después de cargada', v_item.factura_compra_id, auth.uid(), 'compra');

  INSERT INTO stock_ubicaciones (producto_id, ubicacion, cantidad)
  VALUES (p_producto_id, v_item.ubicacion, v_item.cantidad)
  ON CONFLICT (producto_id, ubicacion)
  DO UPDATE SET cantidad = stock_ubicaciones.cantidad + EXCLUDED.cantidad;

  -- docs/56: costo, precio manual y proveedor/márgenes como al cargar, si es la compra más nueva.
  PERFORM aplicar_costo_vinculo_item(p_item_id, p_producto_id);
END;
$function$;
CREATE OR REPLACE FUNCTION public.plan_costo_vinculo_item(p_item_id uuid, p_producto_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public'
AS $function$
DECLARE
  v_item facturas_compra_items%ROWTYPE;
  v_fc facturas_compra%ROWTYPE;
  v_prod productos%ROWTYPE;
  v_prov proveedores%ROWTYPE;
  v_post RECORD;
  v_costo_linea numeric;
  v_pone_costo boolean;
  v_cambia_proveedor boolean;
  v_hereda_margen boolean;  -- docs/78
  v_costo_nuevo numeric;
  v_m1 numeric;
  v_m2 numeric;
  v_manual_nuevo numeric;
  v_cambia boolean;
BEGIN
  SELECT * INTO v_item FROM facturas_compra_items WHERE id = p_item_id;
  SELECT * INTO v_fc FROM facturas_compra WHERE id = v_item.factura_compra_id;
  SELECT * INTO v_prod FROM productos WHERE id = p_producto_id;
  IF v_item.id IS NULL OR v_fc.id IS NULL OR v_prod.id IS NULL THEN
    RETURN NULL;
  END IF;
  -- docs/80: un producto solo para facturas no cambia costo, márgenes, proveedor ni precio.
  IF v_prod.no_inventariable THEN
    RETURN jsonb_build_object('aplica', false, 'no_inventariable', true, 'compra_posterior', NULL,
      'pone_costo', false, 'costo_antes', v_prod.costo, 'costo_nuevo', v_prod.costo,
      'precio_antes', v_prod.precio_venta, 'precio_manual_antes', v_prod.precio_manual,
      'precio_nuevo', v_prod.precio_venta, 'cambia_proveedor', false, 'hereda_margen', false,
      'proveedor_id_nuevo', v_prod.proveedor_id, 'proveedor_nuevo', NULL,
      'margen_1_nuevo', v_prod.margen_1, 'margen_2_nuevo', v_prod.margen_2);
  END IF;
  SELECT * INTO v_prov FROM proveedores WHERE id = v_fc.proveedor_id;

  -- Compra posterior del mismo producto: si existe, ese comprobante ya definió el costo.
  SELECT f2.id, f2.fecha_comprobante, f2.tipo_comprobante, f2.letra, f2.punto_venta, f2.numero_comprobante
  INTO v_post
  FROM facturas_compra f2
  JOIN facturas_compra_items i2 ON i2.factura_compra_id = f2.id
  WHERE i2.producto_id = p_producto_id
    AND f2.id <> v_fc.id
    AND NOT f2.anulada
    AND f2.tipo_comprobante <> 'nota_credito'
    AND (f2.fecha_comprobante, f2.created_at) > (v_fc.fecha_comprobante, v_fc.created_at)
  ORDER BY f2.fecha_comprobante DESC, f2.created_at DESC
  LIMIT 1;

  -- Mismas reglas que cargar_factura_compra (docs/13, docs/34, docs/45).
  v_costo_linea := ROUND(v_item.precio_unitario_sin_iva * (1 - v_item.descuento_porcentaje / 100.0), 2);
  v_pone_costo := v_fc.tipo_comprobante NOT IN ('nota_credito', 'nota_debito') AND v_costo_linea > 0;
  v_cambia_proveedor := v_prod.proveedor_id IS DISTINCT FROM v_fc.proveedor_id;
  -- docs/78: misma red de seguridad que cargar_factura_compra (márgenes 0/0 → default del proveedor).
  v_hereda_margen := v_cambia_proveedor OR (v_prod.margen_1 = 0 AND v_prod.margen_2 = 0
                     AND (v_prov.margen_1_default <> 0 OR v_prov.margen_2_default <> 0));
  v_costo_nuevo := CASE WHEN v_pone_costo THEN v_costo_linea ELSE v_prod.costo END;
  v_m1 := CASE WHEN v_hereda_margen THEN v_prov.margen_1_default ELSE v_prod.margen_1 END;
  v_m2 := CASE WHEN v_hereda_margen THEN v_prov.margen_2_default ELSE v_prod.margen_2 END;
  v_manual_nuevo := CASE WHEN v_pone_costo THEN NULL ELSE v_prod.precio_manual END;
  v_cambia := v_hereda_margen OR v_costo_nuevo IS DISTINCT FROM v_prod.costo
              OR (v_pone_costo AND v_prod.precio_manual IS NOT NULL);

  RETURN jsonb_build_object(
    'aplica', v_post.id IS NULL AND v_cambia,
    'compra_posterior', CASE WHEN v_post.id IS NULL THEN NULL ELSE jsonb_build_object(
        'fecha_comprobante', v_post.fecha_comprobante, 'tipo_comprobante', v_post.tipo_comprobante,
        'letra', v_post.letra, 'punto_venta', v_post.punto_venta, 'numero_comprobante', v_post.numero_comprobante) END,
    'pone_costo', v_pone_costo,
    'costo_antes', v_prod.costo,
    'costo_nuevo', v_costo_nuevo,
    'precio_antes', v_prod.precio_venta,
    'precio_manual_antes', v_prod.precio_manual,
    -- Misma expresión que la columna generada productos.precio_venta.
    'precio_nuevo', COALESCE(v_manual_nuevo, redondear_precio_venta(
        v_costo_nuevo * (1 + v_m1 / 100.0) * (1 + v_m2 / 100.0) * (1 + v_prod.iva_porcentaje / 100.0))),
    'cambia_proveedor', v_cambia_proveedor,
    'hereda_margen', v_hereda_margen,  -- docs/78
    'proveedor_id_nuevo', v_fc.proveedor_id,
    'proveedor_nuevo', v_prov.razon_social,
    'margen_1_nuevo', v_m1,
    'margen_2_nuevo', v_m2);
END;
$function$;

-- ── A3. Corrección del stock que sumó la factura 01629 (antes de prender la marca) ──
-- Se re-verifica el estado relevado el 11/12; si algo cambió, la migración entera se cancela.
DO $$
DECLARE
  v_prod UUID;
  v_factura UUID;
  v_ubicacion ubicacion_stock;
  v_stock NUMERIC;
  v_movs INTEGER;
BEGIN
  SELECT id INTO v_prod FROM productos
  WHERE nombre = 'SERVICIO DE ENVIO' AND codigo_barras = '9999999999';
  IF v_prod IS NULL THEN
    RAISE EXCEPTION 'docs/80: no está el producto SERVICIO DE ENVIO (9999999999)';
  END IF;

  IF EXISTS (SELECT 1 FROM productos WHERE id = v_prod AND no_inventariable) THEN
    RAISE NOTICE 'docs/80: SERVICIO DE ENVIO ya estaba marcado, no se corrige de nuevo';
    RETURN;
  END IF;

  IF EXISTS (SELECT 1 FROM productos WHERE id = v_prod
             AND (costo <> 0 OR margen_1 <> 0 OR margen_2 <> 0 OR precio_manual IS NOT NULL
                  OR proveedor_id IS NOT NULL)) THEN
    RAISE EXCEPTION 'docs/80: SERVICIO DE ENVIO cambió desde el relevamiento (costo/márgenes/proveedor): revisar antes de aplicar';
  END IF;

  SELECT count(*) INTO v_movs FROM movimientos_stock WHERE producto_id = v_prod;
  SELECT m.referencia_id, m.ubicacion INTO v_factura, v_ubicacion
  FROM movimientos_stock m
  JOIN facturas_compra fc ON fc.id = m.referencia_id
  WHERE m.producto_id = v_prod AND m.tipo = 'compra' AND m.cantidad = 1
    AND fc.numero_comprobante = '01629' AND NOT fc.anulada;
  SELECT COALESCE(SUM(cantidad), 0) INTO v_stock FROM stock_ubicaciones WHERE producto_id = v_prod;

  IF v_movs <> 1 OR v_factura IS NULL OR v_stock <> 1 THEN
    RAISE EXCEPTION 'docs/80: el stock de SERVICIO DE ENVIO cambió desde el relevamiento (movimientos %, stock %): revisar antes de aplicar',
      v_movs, v_stock;
  END IF;

  INSERT INTO movimientos_stock (producto_id, ubicacion, tipo, cantidad, motivo, referencia_id, usuario_id, origen)
  VALUES (v_prod, v_ubicacion, 'compra', -1,
          'Correccion: SERVICIO DE ENVIO no lleva stock (docs/80)', v_factura,
          '4b6fc500-fa5f-4512-84b8-13345382b761', 'compra_correccion');
  UPDATE stock_ubicaciones SET cantidad = cantidad - 1 WHERE producto_id = v_prod AND ubicacion = v_ubicacion;

  UPDATE productos SET no_inventariable = true, updated_at = now() WHERE id = v_prod;
END;
$$;

-- ── A4. Red en la base ──
-- Stock: ningún camino (venta, ajuste, reversión, compra de una app vieja) le mueve stock.
CREATE OR REPLACE FUNCTION public.fn_no_inventariable_sin_stock() RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE
  v_nombre TEXT;
BEGIN
  IF TG_TABLE_NAME = 'stock_ubicaciones' AND NEW.cantidad = 0 THEN
    RETURN NEW;
  END IF;
  SELECT nombre INTO v_nombre FROM productos WHERE id = NEW.producto_id AND no_inventariable;
  IF v_nombre IS NOT NULL THEN
    RAISE EXCEPTION '% es solo para facturas de compra: no lleva stock', v_nombre;
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_no_inventariable_sin_stock ON public.movimientos_stock;
CREATE TRIGGER trg_no_inventariable_sin_stock BEFORE INSERT ON public.movimientos_stock
  FOR EACH ROW EXECUTE FUNCTION public.fn_no_inventariable_sin_stock();
DROP TRIGGER IF EXISTS trg_no_inventariable_sin_stock ON public.stock_ubicaciones;
CREATE TRIGGER trg_no_inventariable_sin_stock BEFORE INSERT OR UPDATE ON public.stock_ubicaciones
  FOR EACH ROW EXECUTE FUNCTION public.fn_no_inventariable_sin_stock();

-- Producto: la marca solo cambia desde SQL; con la marca, costo/márgenes/precio quedan como están.
-- "zz": los BEFORE corren por nombre, este va último (después de heredar márgenes del proveedor).
CREATE OR REPLACE FUNCTION public.fn_proteger_no_inventariable() RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
BEGIN
  IF NEW.no_inventariable IS DISTINCT FROM OLD.no_inventariable AND auth.uid() IS NOT NULL THEN
    RAISE EXCEPTION 'La marca "solo para facturas" no se cambia desde las apps';
  END IF;
  IF OLD.no_inventariable AND NEW.no_inventariable THEN
    NEW.costo := OLD.costo;
    NEW.margen_1 := OLD.margen_1;
    NEW.margen_2 := OLD.margen_2;
    NEW.precio_manual := OLD.precio_manual;
    NEW.proveedor_id := OLD.proveedor_id;
    NEW.stock_minimo := OLD.stock_minimo;
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_zz_proteger_no_inventariable ON public.productos;
CREATE TRIGGER trg_zz_proteger_no_inventariable BEFORE UPDATE ON public.productos
  FOR EACH ROW EXECUTE FUNCTION public.fn_proteger_no_inventariable();

REVOKE ALL ON FUNCTION public.fn_no_inventariable_sin_stock() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_proteger_no_inventariable() FROM PUBLIC, anon, authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;

-- ============================== PARTE C (verificación, solo lectura) ==============================
-- SELECT nombre, no_inventariable, costo, margen_1, margen_2, precio_venta FROM productos WHERE no_inventariable;  -- 1 fila: SERVICIO DE ENVIO, 0/0/0/0
-- SELECT COALESCE(SUM(cantidad), 0) FROM stock_ubicaciones s JOIN productos p ON p.id = s.producto_id WHERE p.no_inventariable;  -- 0
-- SELECT tgname FROM pg_trigger WHERE tgname IN ('trg_no_inventariable_sin_stock', 'trg_zz_proteger_no_inventariable');  -- 3 filas
