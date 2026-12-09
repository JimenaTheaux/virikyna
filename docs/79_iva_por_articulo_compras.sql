-- =====================================================================================
-- docs/79 — IVA por artículo en las facturas de compra (21 % o exento en cada ítem)
-- =====================================================================================
-- Pedido (2026-12-08): vienen facturas con artículos gravados y exentos mezclados (ej. libros
-- exentos + juguetes con IVA). Hasta acá el IVA era uno solo por comprobante (docs/45).
--
-- Modelo:
--   · facturas_compra_items.iva_alicuota (0 o 21). Los ítems existentes toman la de su factura,
--     así el historial no cambia.
--   · IVA del comprobante = Σ por alícuota de ROUND(suma de sus líneas × alícuota / 100, 2): neto
--     gravado × 21 %, redondeado una vez; las exentas no suman. Todo en una alícuota = igual que antes.
--   · facturas_compra.iva_alicuota (cabecera) = 21 si algún ítem lleva IVA, 0 si ninguno: en los
--     listados "Exento" nunca miente. facturas_compra_saldo.iva_mixto marca las que mezclan.
--   · cargar_factura_compra: cada ítem puede traer "iva_alicuota"; sin él (apps viejas) vale
--     p_iva_alicuota. cargar_factura_compra_contado delega en ella: sin cambios.
--   · editar_factura_compra: cambiar el IVA del comprobante lo aplica a TODOS los ítems.
--     Mandar el mismo valor que la cabecera no cambia nada (las apps viejas mandan todos los campos
--     siempre: no deben aplanar una factura mixta). Para aplanar una mixta al mismo valor de la
--     cabecera (Mixto → "IVA 21%") va p_iva_a_todos = true (parámetro nuevo).
--   · Espejo en la pantalla: packages/shared/lib/totalesCompra.ts (calcularTotalesFacturaCompra).
--
-- Orden: PARTE A (transacción) → apps (Local, Gestión, Inventario). Re-corrible.
-- Pruebas: docs/79b (BEGIN … RAISE 'RESULTADO'; no deja nada).
-- =====================================================================================

-- ============================== PARTE A ==============================
BEGIN;

-- ── A1. Columna en los ítems + historial ──
ALTER TABLE public.facturas_compra_items ADD COLUMN IF NOT EXISTS iva_alicuota NUMERIC;
UPDATE public.facturas_compra_items i
SET iva_alicuota = fc.iva_alicuota
FROM public.facturas_compra fc
WHERE fc.id = i.factura_compra_id AND i.iva_alicuota IS NULL;
ALTER TABLE public.facturas_compra_items ALTER COLUMN iva_alicuota SET DEFAULT 21;
ALTER TABLE public.facturas_compra_items ALTER COLUMN iva_alicuota SET NOT NULL;
ALTER TABLE public.facturas_compra_items DROP CONSTRAINT IF EXISTS facturas_compra_items_iva_alicuota_valida;
ALTER TABLE public.facturas_compra_items ADD CONSTRAINT facturas_compra_items_iva_alicuota_valida
  CHECK (iva_alicuota IN (0, 21));

-- ── A2. Carga: IVA por ítem (definición de producción del 08/12, con docs/78, + docs/79) ──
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

-- ── A3. Edición: el IVA del comprobante se aplica a todos los ítems ──
-- Firma nueva (p_iva_a_todos al final, con default): se borra la anterior para no dejar dos.
DROP FUNCTION IF EXISTS public.editar_factura_compra(uuid, tipo_comprobante_compra, letra_comprobante_compra, text, text, date, date, forma_pago_compra, numeric, numeric);
CREATE OR REPLACE FUNCTION public.editar_factura_compra(p_factura_id uuid, p_tipo_comprobante tipo_comprobante_compra DEFAULT NULL::tipo_comprobante_compra, p_letra letra_comprobante_compra DEFAULT NULL::letra_comprobante_compra, p_punto_venta text DEFAULT NULL::text, p_numero_comprobante text DEFAULT NULL::text, p_fecha_comprobante date DEFAULT NULL::date, p_fecha_fiscal date DEFAULT NULL::date, p_forma_pago forma_pago_compra DEFAULT NULL::forma_pago_compra, p_iva_alicuota numeric DEFAULT NULL::numeric, p_ajuste_redondeo numeric DEFAULT NULL::numeric, p_iva_a_todos boolean DEFAULT false)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_tipo_actual tipo_comprobante_compra;
  v_alicuota_actual NUMERIC;    -- docs/45
  v_forma_pago_actual forma_pago_compra;  -- docs/57
  v_ajuste_actual NUMERIC;      -- docs/71
  v_total_sin_iva NUMERIC;
  v_tipo_nuevo tipo_comprobante_compra;
  v_alicuota_nueva NUMERIC;
  v_ajuste_nuevo NUMERIC;
  v_iva_nuevo NUMERIC;
  v_cambia_iva BOOLEAN;         -- docs/79
  v_cambia_importes BOOLEAN;
  v_tiene_aplicaciones BOOLEAN;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM perfiles WHERE id = auth.uid() AND rol = 'admin' AND activo = true) THEN
    RAISE EXCEPTION 'Solo un administrador puede editar una factura de compra ya cargada';
  END IF;
  IF EXISTS (SELECT 1 FROM facturas_compra WHERE id = p_factura_id AND anulada = true) THEN
    RAISE EXCEPTION 'Esta factura está anulada, no se edita';
  END IF;
  IF p_iva_alicuota IS NOT NULL AND p_iva_alicuota NOT IN (0, 21) THEN
    RAISE EXCEPTION 'Alícuota de IVA inválida: tiene que ser 21 %% o exento (0)';
  END IF;

  SELECT tipo_comprobante, iva_alicuota, forma_pago, ajuste_redondeo, total_sin_iva
  INTO v_tipo_actual, v_alicuota_actual, v_forma_pago_actual, v_ajuste_actual, v_total_sin_iva
  FROM facturas_compra WHERE id = p_factura_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Factura de compra no encontrada';
  END IF;

  -- docs/45 + docs/71: tipo, alícuota y ajuste definen el total (y, de/a NC, si suma o resta deuda).
  -- Con pagos o NC aplicados vigentes no se tocan: cambiaría lo que ya se imputó. Mandar el mismo
  -- valor no cuenta como cambio (la UI manda todos los campos siempre).
  -- docs/79: el IVA cambia si la alícuota pedida es otra que la de la cabecera, o si se pide
  -- aplicarla a todos (p_iva_a_todos) y algún ítem tiene otra. Cambiarlo pisa la de cada ítem.
  v_tipo_nuevo := COALESCE(p_tipo_comprobante, v_tipo_actual);
  v_cambia_iva := p_iva_alicuota IS NOT NULL AND (
    p_iva_alicuota IS DISTINCT FROM v_alicuota_actual
    OR (COALESCE(p_iva_a_todos, false) AND EXISTS (
          SELECT 1 FROM facturas_compra_items WHERE factura_compra_id = p_factura_id AND iva_alicuota <> p_iva_alicuota)));
  v_alicuota_nueva := CASE WHEN v_cambia_iva THEN p_iva_alicuota ELSE v_alicuota_actual END;
  v_ajuste_nuevo := COALESCE(ROUND(p_ajuste_redondeo, 2), v_ajuste_actual);
  v_cambia_importes := v_tipo_nuevo IS DISTINCT FROM v_tipo_actual
                       OR v_cambia_iva
                       OR v_ajuste_nuevo IS DISTINCT FROM v_ajuste_actual;
  v_tiene_aplicaciones := EXISTS (
    SELECT 1 FROM pagos_proveedor_aplicaciones
    WHERE (factura_compra_id = p_factura_id OR nota_credito_id = p_factura_id)
      AND revertida_at IS NULL);

  IF v_cambia_importes AND v_tiene_aplicaciones THEN
    RAISE EXCEPTION 'Este comprobante ya tiene pagos o notas de crédito aplicados: no se puede cambiar el tipo, el IVA ni el ajuste por redondeo. Revertí esos pagos primero';
  END IF;
  -- docs/57: la forma de pago es una etiqueta (cambiarla no crea ni borra pagos). Con pagos aplicados
  -- queda fija, para que una factura pagada de contado no pase a figurar en cuenta corriente.
  IF p_forma_pago IS NOT NULL AND p_forma_pago IS DISTINCT FROM v_forma_pago_actual AND v_tiene_aplicaciones THEN
    RAISE EXCEPTION 'Este comprobante ya tiene pagos aplicados: no se puede cambiar la forma de pago. Revertí esos pagos primero';
  END IF;

  -- docs/79: mismo cálculo que cargar_factura_compra, por alícuota sobre las líneas guardadas (con
  -- la alícuota nueva si cambia). Sin ítems: sobre el total sin IVA guardado, como antes.
  SELECT COALESCE(SUM(ROUND(x.base * x.alicuota / 100, 2)), ROUND(v_total_sin_iva * v_alicuota_nueva / 100, 2))
  INTO v_iva_nuevo
  FROM (
    SELECT CASE WHEN v_cambia_iva THEN p_iva_alicuota ELSE i.iva_alicuota END AS alicuota,
           SUM(i.precio_total_sin_iva) AS base
    FROM facturas_compra_items i
    WHERE i.factura_compra_id = p_factura_id
    GROUP BY 1
  ) x;
  IF v_cambia_importes AND v_total_sin_iva + v_iva_nuevo + v_ajuste_nuevo < 0 THEN
    RAISE EXCEPTION 'El total del comprobante no puede quedar negativo: el ajuste por redondeo (%) es mayor que el total (%)',
      formato_pesos(v_ajuste_nuevo), formato_pesos(v_total_sin_iva + v_iva_nuevo);
  END IF;

  IF v_cambia_iva THEN
    UPDATE facturas_compra_items SET iva_alicuota = p_iva_alicuota WHERE factura_compra_id = p_factura_id;
  END IF;

  UPDATE facturas_compra SET
    tipo_comprobante = v_tipo_nuevo,
    letra = COALESCE(p_letra, letra),
    punto_venta = COALESCE(p_punto_venta, punto_venta),
    numero_comprobante = COALESCE(p_numero_comprobante, numero_comprobante),
    fecha_comprobante = COALESCE(p_fecha_comprobante, fecha_comprobante),
    fecha_fiscal = COALESCE(p_fecha_fiscal, fecha_fiscal),
    forma_pago = COALESCE(p_forma_pago, forma_pago),
    -- docs/71: el ajuste se conserva (antes, cambiar la alícuota lo habría borrado del total).
    iva_alicuota = v_alicuota_nueva,
    ajuste_redondeo = v_ajuste_nuevo,
    iva = CASE WHEN v_cambia_importes THEN v_iva_nuevo ELSE iva END,
    total = CASE WHEN v_cambia_importes THEN total_sin_iva + v_iva_nuevo + v_ajuste_nuevo ELSE total END
  WHERE id = p_factura_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.editar_factura_compra(uuid, tipo_comprobante_compra, letra_comprobante_compra, text, text, date, date, forma_pago_compra, numeric, numeric, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.editar_factura_compra(uuid, tipo_comprobante_compra, letra_comprobante_compra, text, text, date, date, forma_pago_compra, numeric, numeric, boolean) TO authenticated, service_role;

-- ── A4. Vista con saldo: marca de IVA mixto (al final; repite security_invoker, ver docs/38) ──
CREATE OR REPLACE VIEW public.facturas_compra_saldo WITH (security_invoker = on) AS
 SELECT fc.id,
    fc.proveedor_id,
    fc.tipo_comprobante,
    fc.letra,
    fc.punto_venta,
    fc.numero_comprobante,
    fc.fecha_comprobante,
    fc.fecha_fiscal,
    fc.forma_pago,
    fc.total_sin_iva,
    fc.iva,
    fc.total,
    fc.usuario_id,
    fc.created_at,
    fc.anulada,
    x.aplicado AS total_pagado,
        CASE
            WHEN (fc.anulada OR (fc.tipo_comprobante = 'nota_credito'::tipo_comprobante_compra)) THEN (0)::numeric
            ELSE (fc.total - x.aplicado)
        END AS saldo_pendiente,
    x.aplicado AS total_aplicado,
        CASE
            WHEN ((fc.tipo_comprobante = 'nota_credito'::tipo_comprobante_compra) AND (NOT fc.anulada)) THEN (fc.total - x.aplicado)
            ELSE (0)::numeric
        END AS credito_disponible,
        CASE
            WHEN fc.anulada THEN 'anulada'::text
            WHEN ((fc.total - x.aplicado) <= (0)::numeric) THEN 'pagada'::text
            WHEN (x.aplicado > (0)::numeric) THEN 'parcial'::text
            ELSE 'pendiente'::text
        END AS estado,
    fc.copiada_de_id,
    fc.iva_alicuota,
    fc.tipo_compra,
    fc.devuelve_mercaderia,
    fc.ajuste_redondeo,
    EXISTS (SELECT 1 FROM facturas_compra_items i WHERE i.factura_compra_id = fc.id AND i.iva_alicuota <> fc.iva_alicuota) AS iva_mixto  -- docs/79
   FROM (facturas_compra fc
     CROSS JOIN LATERAL ( SELECT
                CASE
                    WHEN (fc.tipo_comprobante = 'nota_credito'::tipo_comprobante_compra) THEN ( SELECT COALESCE(sum(a.monto), (0)::numeric) AS "coalesce"
                       FROM pagos_proveedor_aplicaciones a
                      WHERE ((a.nota_credito_id = fc.id) AND (a.revertida_at IS NULL)))
                    ELSE ( SELECT COALESCE(sum(a.monto), (0)::numeric) AS "coalesce"
                       FROM pagos_proveedor_aplicaciones a
                      WHERE ((a.factura_compra_id = fc.id) AND (a.revertida_at IS NULL)))
                END AS aplicado) x);

NOTIFY pgrst, 'reload schema';
COMMIT;

-- ============================== PARTE C (verificación, solo lectura) ==============================
-- SELECT reloptions FROM pg_class WHERE relname = 'facturas_compra_saldo';  -- {security_invoker=on}
-- SELECT count(*) FROM facturas_compra_items WHERE iva_alicuota IS NULL;      -- 0
-- SELECT count(*) FROM facturas_compra_saldo WHERE iva_mixto;                  -- 0 hasta la primera mixta
