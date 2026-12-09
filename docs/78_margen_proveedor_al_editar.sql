-- =====================================================================================
-- docs/78 — Márgenes del proveedor: al editar la ficha y como red de seguridad en la factura
-- =====================================================================================
-- Consulta de Alicia (2026-12-08): "algunos productos que entran por factura toman el margen del
-- proveedor y otros no".
--
-- Diagnóstico: la factura (cargar_factura_compra) hereda los márgenes default del proveedor solo
-- cuando el producto CAMBIA de proveedor (sin proveedor incluido). Los productos de la carga inicial
-- nacen sin proveedor y con márgenes 0/0; si antes de la factura se les asignó el proveedor
-- EDITANDO la ficha, la ficha dejaba los márgenes en 0/0 (solo el alta los sigue) y la factura ya
-- no veía cambio de proveedor. Cuando además le pone costo, borra el precio manual y el producto
-- queda a costo + IVA. Al 08/12: 77 productos activos con 0/0 bajo un proveedor con default ≠ 0/0
-- (4 ya vendiéndose al costo, 73 con precio manual que se iban al costo en la próxima factura).
-- Unas 99 ediciones así desde octubre. Márgenes puestos a mano (≠ 0/0, ej. libros 55/20) son
-- correctos según la dueña y no se tocan.
--
-- Cambios:
--   1. Editar la ficha: si cambia el proveedor (a uno, no a "sin proveedor") y en la misma edición
--      NO se tocaron los márgenes, toman los default del proveedor nuevo (trigger BEFORE UPDATE,
--      vale para Local, Gestión, Inventario y cualquier otro UPDATE). Si en la misma edición un
--      admin cambió los márgenes, se respetan los suyos. Un cajero puede cambiar el proveedor: los
--      márgenes heredados no cuentan como "modificar el margen" (fn_proteger_margen_producto).
--   2. Factura (cargar_factura_compra y vincular un ítem después, plan/aplicar_costo_vinculo_item):
--      un producto con márgenes 0/0 toma los default del proveedor de la factura aunque ya sea de
--      ese proveedor (si el default del proveedor no es 0/0). Espejo en la vista previa:
--      packages/shared/lib/precios.ts (cambiosPrecioFactura).
--   3. Datos: los productos con 0/0 bajo un proveedor con default ≠ 0/0 pasan a esos default.
--
-- Funciones 2: definición de producción del 08/12 (pg_get_functiondef) + los cambios docs/78.
-- Orden: PARTE A → PARTE B (datos, con guarda) → apps (Local, Gestión, Inventario). Re-corrible.
-- Pruebas: docs/78b (BEGIN … ROLLBACK; no deja nada).
-- =====================================================================================

-- ============================== PARTE A ==============================
BEGIN;

-- ── A1. Editar la ficha: cambio de proveedor sin tocar márgenes → default del proveedor nuevo ──
-- Nombre "trg_heredar_…": los BEFORE corren en orden alfabético, así va antes de
-- trg_proteger_margen_producto (que ve los márgenes ya heredados).
CREATE OR REPLACE FUNCTION public.fn_heredar_margen_proveedor()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF NEW.proveedor_id IS NOT NULL
     AND NEW.proveedor_id IS DISTINCT FROM OLD.proveedor_id
     AND NEW.margen_1 IS NOT DISTINCT FROM OLD.margen_1
     AND NEW.margen_2 IS NOT DISTINCT FROM OLD.margen_2 THEN
    SELECT margen_1_default, margen_2_default INTO NEW.margen_1, NEW.margen_2
    FROM proveedores WHERE id = NEW.proveedor_id;
    -- Proveedor inexistente: la FK lo frena después; los márgenes no quedan en NULL.
    NEW.margen_1 := COALESCE(NEW.margen_1, OLD.margen_1);
    NEW.margen_2 := COALESCE(NEW.margen_2, OLD.margen_2);
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.fn_heredar_margen_proveedor() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_heredar_margen_proveedor ON public.productos;
CREATE TRIGGER trg_heredar_margen_proveedor BEFORE UPDATE ON public.productos
  FOR EACH ROW EXECUTE FUNCTION public.fn_heredar_margen_proveedor();

-- ── A2. Protección de márgenes: heredar los del proveedor nuevo no es "modificar el margen" ──
CREATE OR REPLACE FUNCTION public.fn_proteger_margen_producto()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF (NEW.margen_1 IS DISTINCT FROM OLD.margen_1) OR (NEW.margen_2 IS DISTINCT FROM OLD.margen_2) THEN
    IF current_setting('virikyna.margen_auto_herencia', true) = 'true' THEN
      NULL;  -- docs/47: antes RETURN NEW; ahora sigue para revisar el IVA (que no se hereda)
    ELSIF NEW.proveedor_id IS DISTINCT FROM OLD.proveedor_id
          AND EXISTS (SELECT 1 FROM proveedores WHERE id = NEW.proveedor_id
                      AND margen_1_default = NEW.margen_1 AND margen_2_default = NEW.margen_2) THEN
      NULL;  -- docs/78: cambio de proveedor con sus márgenes default (lo puede hacer un cajero)
    ELSIF NOT EXISTS (SELECT 1 FROM perfiles WHERE id = auth.uid() AND rol = 'admin' AND activo = true) THEN
      RAISE EXCEPTION 'Solo un administrador puede modificar el margen de un producto';
    END IF;
  END IF;
  -- docs/47: el IVA define el precio igual que los márgenes → misma regla, solo admin.
  IF NEW.iva_porcentaje IS DISTINCT FROM OLD.iva_porcentaje
     AND NOT EXISTS (SELECT 1 FROM perfiles WHERE id = auth.uid() AND rol = 'admin' AND activo = true) THEN
    RAISE EXCEPTION 'Solo un administrador puede modificar el IVA de un producto';
  END IF;
  RETURN NEW;
END;
$function$;

-- ── A3. Factura: márgenes 0/0 → default del proveedor de la factura ──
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
    JOIN productos p ON p.id = x.producto_id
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

  v_iva := ROUND(v_total_sin_iva * p_iva_alicuota / 100, 2);  -- docs/45 (antes: × 0.21 fijo)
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
         p_iva_alicuota,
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
           orden)  -- docs/72
    VALUES (v_factura_id, NULLIF(v_item->>'producto_id','')::UUID, v_item->>'descripcion',
           (v_item->>'cantidad')::NUMERIC, (v_item->>'precio_unitario_sin_iva')::NUMERIC,
           COALESCE((v_item->>'descuento_porcentaje')::NUMERIC,0), v_precio_total_sin_iva,
           COALESCE((v_item->>'ubicacion')::ubicacion_stock, 'local'),
           v_orden);

    v_producto_id := NULLIF(v_item->>'producto_id','')::UUID;

    -- docs/55: una NC no suma stock nunca (antes sumaba como una compra). Con devolución de
    -- mercadería, resta lo devuelto (ajuste con referencia a la NC, igual que las devoluciones de
    -- venta de docs/24: el Historial no lo ofrece revertir suelto, se revierte anulando la NC).
    IF v_producto_id IS NOT NULL AND NOT v_nc THEN
      INSERT INTO movimientos_stock (producto_id, ubicacion, tipo, cantidad, referencia_id, usuario_id, origen)  -- docs/70: origen
      VALUES (v_producto_id, COALESCE((v_item->>'ubicacion')::ubicacion_stock,'local'),
             'compra', (v_item->>'cantidad')::NUMERIC, v_factura_id, auth.uid(), 'compra');

      INSERT INTO stock_ubicaciones (producto_id, ubicacion, cantidad)
      VALUES (v_producto_id, COALESCE((v_item->>'ubicacion')::ubicacion_stock,'local'), (v_item->>'cantidad')::NUMERIC)
      ON CONFLICT (producto_id, ubicacion)
      DO UPDATE SET cantidad = stock_ubicaciones.cantidad + (v_item->>'cantidad')::NUMERIC;
    ELSIF v_producto_id IS NOT NULL AND v_devuelve THEN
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

-- Vincular un ítem libre después (docs/56): misma regla.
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

CREATE OR REPLACE FUNCTION public.aplicar_costo_vinculo_item(p_item_id uuid, p_producto_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE
  v_plan jsonb;
  v_cambia_proveedor boolean;
BEGIN
  -- Lock antes del plan: una carga de factura simultánea del mismo producto espera.
  PERFORM 1 FROM productos WHERE id = p_producto_id FOR UPDATE;
  v_plan := plan_costo_vinculo_item(p_item_id, p_producto_id);
  IF v_plan IS NULL OR NOT (v_plan->>'aplica')::boolean THEN
    RETURN v_plan;
  END IF;

  -- docs/78: también cuando el plan hereda márgenes por estar en 0/0 (mismo proveedor).
  v_cambia_proveedor := (v_plan->>'cambia_proveedor')::boolean
                        OR COALESCE((v_plan->>'hereda_margen')::boolean, false);
  IF v_cambia_proveedor THEN
    PERFORM set_config('virikyna.margen_auto_herencia', 'true', true);
  END IF;

  PERFORM set_config('virikyna.origen_precio', 'factura', true);  -- docs/67
  UPDATE productos
  SET proveedor_id = (v_plan->>'proveedor_id_nuevo')::uuid,
      margen_1 = (v_plan->>'margen_1_nuevo')::numeric,
      margen_2 = (v_plan->>'margen_2_nuevo')::numeric,
      costo = (v_plan->>'costo_nuevo')::numeric,
      precio_manual = CASE WHEN (v_plan->>'pone_costo')::boolean THEN NULL ELSE precio_manual END,
      updated_at = now()
  WHERE id = p_producto_id;
  PERFORM set_config('virikyna.origen_precio', '', true);  -- docs/67

  IF v_cambia_proveedor THEN
    PERFORM set_config('virikyna.margen_auto_herencia', 'false', true);
  END IF;
  RETURN v_plan;
END;
$function$;

COMMIT;

-- ============================== PARTE B ==============================
-- Datos: productos con márgenes 0/0 bajo un proveedor con default ≠ 0/0 → default del proveedor.
-- Guarda: relevados 77 el 08/12 (todos activos, ninguno puesto en 0/0 a propósito según la
-- auditoría). Si hay más, se corta: revisar antes de seguir. Menos está bien (re-corrible, o los
-- arregló una factura o Alicia mientras tanto).
-- Los que tienen precio manual no cambian de precio hoy; los que ya están con la fórmula (4)
-- pasan a su precio con margen (queda en productos_precios_historial con origen 'margen' y la
-- alerta de etiquetas de docs/67 los muestra para reetiquetar).
BEGIN;
DO $$
DECLARE
  v_n integer;
BEGIN
  SELECT count(*) INTO v_n
  FROM productos p JOIN proveedores pv ON pv.id = p.proveedor_id
  WHERE p.margen_1 = 0 AND p.margen_2 = 0
    AND (pv.margen_1_default <> 0 OR pv.margen_2_default <> 0);
  IF v_n > 77 THEN
    RAISE EXCEPTION 'docs/78 PARTE B: hay % productos en 0/0 (se relevaron 77). Revisar antes de corregir.', v_n;
  END IF;

  PERFORM set_config('virikyna.margen_auto_herencia', 'true', true);
  UPDATE productos p
  SET margen_1 = pv.margen_1_default,
      margen_2 = pv.margen_2_default,
      updated_at = now()
  FROM proveedores pv
  WHERE pv.id = p.proveedor_id
    AND p.margen_1 = 0 AND p.margen_2 = 0
    AND (pv.margen_1_default <> 0 OR pv.margen_2_default <> 0);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM set_config('virikyna.margen_auto_herencia', 'false', true);
  RAISE NOTICE 'docs/78 PARTE B: % productos pasaron a los márgenes de su proveedor', v_n;
END $$;
COMMIT;

-- ============================== PARTE C (verificación, solo lectura) ==============================
-- Debe dar 0:
-- SELECT count(*) FROM productos p JOIN proveedores pv ON pv.id = p.proveedor_id
-- WHERE p.margen_1 = 0 AND p.margen_2 = 0 AND (pv.margen_1_default <> 0 OR pv.margen_2_default <> 0);
