-- =====================================================================================
-- docs/82 — Revertir un retiro de caja desde el Historial lo saca también de la caja del local
-- =====================================================================================
-- Caso (2026-12-17): Ale cargó un retiro de $6.000 que en realidad era un egreso; Alicia lo revirtió
-- desde el Historial. revertir_movimiento solo compensó la cuenta Efectivo de Caja Gestión: la fila de
-- retiros_caja quedó y cerrar_caja (que suma retiros_caja del día) la siguió contando en el Cierre Z.
-- Ese caso se corrigió a mano el 21/12 (egreso "Kiosco (pedido alicia)" + baja del retiro + Z).
--
-- Cambios:
--   A1. anular_retiro_de_movimiento(movimiento jsonb, motivo) — interna (sin GRANT a las apps):
--       si el movimiento es el de un retiro de caja, borra la fila de retiros_caja y deja la baja en
--       auditoria (retiros_caja no audita DELETE). Frena si:
--         · el movimiento ya es la corrección de un retiro (revertir la reversión volvería a sumar
--           Efectivo con el retiro ya borrado);
--         · ya hay un Cierre Z de ese día posterior al retiro: el Z es una foto y no se recalcula,
--           así que se corrige aparte (como el caso del 17/12).
--   A2. revertir_movimiento (Historial): la llama antes del contra-asiento.
--   A3. eliminar_movimiento_cuenta: la llama (hoy ninguna app la usa; queda coherente).
--   A4. editar_movimiento_cuenta: un retiro de caja no se edita (las apps no lo ofrecen; la base
--       lo frena por si acaso).
-- Base: definiciones de producción del 2026-12-21 (el guard A0 frena si cambiaron).
-- Orden: PARTE A (transacción, re-corrible) → Gestión (texto del botón Revertir). Local no cambia.
-- Pruebas: docs/82b (BEGIN … RAISE 'RESULTADO'; no deja nada).
-- =====================================================================================

-- ============================== PARTE A ==============================
BEGIN;

-- ── A0. Guarda: las funciones que se reemplazan son las relevadas (o ya tienen docs/82) ──
DO $guard$
DECLARE v_r record;
BEGIN
  FOR v_r IN
    SELECT p.proname, md5(p.prosrc) AS md5, e.md5 AS esperado, p.prosrc LIKE '%anular_retiro_de_movimiento%' OR p.prosrc LIKE '%docs/82%' AS ya
    FROM pg_proc p
    JOIN (VALUES ('editar_movimiento_cuenta', '57e1746abcf3b4ba39d0394ad2ec4f38'),
                 ('eliminar_movimiento_cuenta', '5cb145af4333cf98af20b42549805ea4'),
                 ('revertir_movimiento', 'cac35ff81ad597644d591c470f0ad80d')) AS e(proname, md5) ON e.proname = p.proname
    WHERE p.pronamespace = 'public'::regnamespace
  LOOP
    IF NOT v_r.ya AND v_r.md5 <> v_r.esperado THEN
      RAISE EXCEPTION 'docs/82: % cambió en producción desde el relevamiento — regenerar la migración', v_r.proname;
    END IF;
  END LOOP;
END;
$guard$;

-- ── A1. Baja del retiro de caja de un movimiento ──
CREATE OR REPLACE FUNCTION public.anular_retiro_de_movimiento(p_movimiento jsonb, p_motivo text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_ret retiros_caja%ROWTYPE;
BEGIN
  IF p_movimiento->>'tipo' IS DISTINCT FROM 'retiro' THEN
    RETURN;
  END IF;
  IF NULLIF(p_movimiento->>'revierte_movimiento_id', '') IS NOT NULL THEN
    RAISE EXCEPTION 'Esto ya es la corrección de un retiro: no se revierte. Si el retiro existió, cargalo de nuevo en la caja del local';
  END IF;

  SELECT * INTO v_ret FROM retiros_caja WHERE movimiento_cuenta_id = (p_movimiento->>'id')::uuid FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;  -- movimiento de tipo retiro sin caja del local (o ya dado de baja)
  END IF;

  IF EXISTS (SELECT 1 FROM cierres_caja
             WHERE tipo = 'z' AND turno_fecha = v_ret.fecha AND created_at > v_ret.created_at) THEN
    RAISE EXCEPTION 'Ese retiro ya entró en el Cierre Z del %: revertirlo no corrige la caja del local. Hay que corregir el cierre',
      to_char(v_ret.fecha, 'DD/MM/YYYY');
  END IF;

  DELETE FROM retiros_caja WHERE id = v_ret.id;
  INSERT INTO auditoria (tabla_afectada, registro_id, accion, valores_anteriores, usuario_id, nota)
  VALUES ('retiros_caja', v_ret.id, 'eliminacion', to_jsonb(v_ret), auth.uid(),
          p_motivo || ': el retiro sale también de la caja del local (docs/82)');
END;
$function$;
REVOKE ALL ON FUNCTION public.anular_retiro_de_movimiento(jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.anular_retiro_de_movimiento(jsonb, text) TO service_role;
COMMENT ON FUNCTION public.anular_retiro_de_movimiento(jsonb, text) IS
  'docs/82: interna. Si el movimiento de cuenta es el de un retiro de caja, borra el retiro (con auditoría). Frena si ya hay Cierre Z de ese día o si el movimiento ya es una corrección.';

-- ── A2. Historial › Revertir ──
CREATE OR REPLACE FUNCTION public.revertir_movimiento(p_auditoria_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_auditoria auditoria%ROWTYPE;
  v_row JSONB;
  v_pago_orig_id UUID;
  v_pago_rev_id UUID;
  v_monto NUMERIC;
  v_egreso egresos%ROWTYPE;
  v_egreso_rev_id UUID;  -- docs/38
  v_medio pagos_proveedor_medios%ROWTYPE;  -- docs/65
  v_medio_rev_id UUID;
  v_mapa_medios JSONB := '{}'::jsonb;  -- medio original → medio espejo
  v_egresos_revertidos INT := 0;
  v_medio_cli pagos_cliente_medios%ROWTYPE;  -- docs/68
BEGIN
  IF NOT EXISTS (SELECT 1 FROM perfiles WHERE id = auth.uid() AND rol = 'admin' AND activo = true) THEN
    RAISE EXCEPTION 'Solo un administrador puede revertir movimientos';
  END IF;

  SELECT * INTO v_auditoria FROM auditoria WHERE id = p_auditoria_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Acción no encontrada'; END IF;
  IF EXISTS (SELECT 1 FROM auditoria WHERE revierte_auditoria_id = p_auditoria_id) THEN
    RAISE EXCEPTION 'Esta acción ya fue revertida';
  END IF;

  v_row := v_auditoria.valores_nuevos;

  -- docs/76: los dos lados de una compensación se revierten juntos.
  IF v_auditoria.tabla_afectada IN ('pagos_proveedor', 'pagos_cliente') AND NULLIF(v_row->>'compensacion_id', '') IS NOT NULL THEN
    RAISE EXCEPTION 'Es parte de una compensación: revertila desde la cuenta corriente (Revertir compensación)';
  END IF;

  IF v_auditoria.tabla_afectada = 'movimientos_stock' THEN
    IF (v_row->>'tipo') <> 'ajuste' OR v_row->>'referencia_id' IS NOT NULL THEN
      RAISE EXCEPTION 'Solo se puede revertir un ajuste de stock manual (no una venta, compra, ni una reposición automática)';
    END IF;

    INSERT INTO movimientos_stock (producto_id, ubicacion, tipo, cantidad, motivo, usuario_id, origen)  -- docs/70: origen
    VALUES ((v_row->>'producto_id')::UUID, (v_row->>'ubicacion')::ubicacion_stock, 'ajuste',
            -1 * (v_row->>'cantidad')::NUMERIC, 'Reversión de ajuste (auditoría)', auth.uid(), 'reversion_ajuste');

    INSERT INTO stock_ubicaciones (producto_id, ubicacion, cantidad)
    VALUES ((v_row->>'producto_id')::UUID, (v_row->>'ubicacion')::ubicacion_stock, -1 * (v_row->>'cantidad')::NUMERIC)
    ON CONFLICT (producto_id, ubicacion)
    DO UPDATE SET cantidad = stock_ubicaciones.cantidad - (v_row->>'cantidad')::NUMERIC;

  ELSIF v_auditoria.tabla_afectada = 'egresos' THEN
    INSERT INTO egresos (cierre_caja_id, origen, categoria, monto, descripcion, forma_pago, usuario_id, revierte_egreso_id, cuenta_id)
    VALUES (NULLIF(v_row->>'cierre_caja_id','')::UUID, (v_row->>'origen')::origen_egreso, (v_row->>'categoria')::categoria_egreso,
            -1 * (v_row->>'monto')::NUMERIC, 'Reversión: ' || COALESCE(v_row->>'descripcion', ''),
            (v_row->>'forma_pago')::forma_pago_egreso, auth.uid(), (v_row->>'id')::UUID,
            NULLIF(v_row->>'cuenta_id','')::UUID)  -- docs/77
    RETURNING id INTO v_egreso_rev_id;

    -- docs/38: contra-movimiento de cuenta, espejo de lo que movió el egreso original.
    INSERT INTO movimientos_cuenta (cuenta_id, tipo, monto, descripcion, referencia_id, usuario_id)
    SELECT mc.cuenta_id, mc.tipo, -1 * mc.monto, 'Reversión de egreso', v_egreso_rev_id, auth.uid()
    FROM movimientos_cuenta mc
    WHERE mc.referencia_id = (v_row->>'id')::UUID;

  ELSIF v_auditoria.tabla_afectada = 'pagos_proveedor' THEN
    v_pago_orig_id := (v_row->>'id')::UUID;
    v_monto := (v_row->>'monto')::NUMERIC;

    IF v_row->>'revierte_pago_proveedor_id' IS NOT NULL OR v_monto < 0 THEN
      RAISE EXCEPTION 'Esto ya es la reversión de un pago — no se revierte de nuevo';
    END IF;

    INSERT INTO pagos_proveedor (
      proveedor_id, factura_compra_id, monto, forma_pago, usuario_id, revierte_pago_proveedor_id,
      cheque_numero, cheque_fecha_salida, cheque_fecha_vencimiento, nota,
      ajuste_redondeo  -- docs/71
    )
    VALUES (
      (v_row->>'proveedor_id')::UUID, NULLIF(v_row->>'factura_compra_id','')::UUID,
      -1 * v_monto, (v_row->>'forma_pago')::forma_pago_egreso, auth.uid(), v_pago_orig_id,
      v_row->>'cheque_numero', NULLIF(v_row->>'cheque_fecha_salida','')::DATE, NULLIF(v_row->>'cheque_fecha_vencimiento','')::DATE,
      'Reversión desde Historial',
      -1 * COALESCE((v_row->>'ajuste_redondeo')::NUMERIC, 0)
    )
    RETURNING id INTO v_pago_rev_id;

    -- docs/65: cada medio del pago tiene su espejo negativo en la reversión (los cheques salen de
    -- la cartera vigente).
    FOR v_medio IN
      SELECT * FROM pagos_proveedor_medios WHERE pago_proveedor_id = v_pago_orig_id ORDER BY orden
    LOOP
      INSERT INTO pagos_proveedor_medios (pago_proveedor_id, medio, monto, numero, banco, fecha_salida, fecha_pago, propio, orden, revierte_medio_id, cuenta_id)
      VALUES (v_pago_rev_id, v_medio.medio, -1 * v_medio.monto, v_medio.numero, v_medio.banco, v_medio.fecha_salida,
              v_medio.fecha_pago, v_medio.propio, v_medio.orden, v_medio.id, v_medio.cuenta_id)
      RETURNING id INTO v_medio_rev_id;
      v_mapa_medios := v_mapa_medios || jsonb_build_object(v_medio.id::text, v_medio_rev_id);
    END LOOP;

    IF v_monto <> 0 THEN
      -- docs/65: todos los egresos del pago (uno por medio), con su origen real (turno = caja de
      -- Local, general = Gestión). Antes se tomaba uno solo (LIMIT 1).
      -- docs/76: con su categoría (sueldo o pago a proveedor).
      FOR v_egreso IN
        SELECT * FROM egresos
        WHERE pago_proveedor_id = v_pago_orig_id AND revierte_egreso_id IS NULL
        ORDER BY created_at, id
      LOOP
        INSERT INTO egresos (origen, categoria, monto, descripcion, forma_pago, usuario_id, revierte_egreso_id,
                             pago_proveedor_id, pago_proveedor_medio_id, cuenta_id)
        VALUES (v_egreso.origen, v_egreso.categoria, -1 * v_egreso.monto,
                CASE WHEN v_egreso.categoria = 'sueldo' THEN 'Reversión de sueldo' ELSE 'Reversión de pago a proveedor' END,
                v_egreso.forma_pago, auth.uid(), v_egreso.id, v_pago_rev_id,
                (v_mapa_medios->>(v_egreso.pago_proveedor_medio_id::text))::UUID, v_egreso.cuenta_id);
        v_egresos_revertidos := v_egresos_revertidos + 1;
      END LOOP;

      IF v_egresos_revertidos = 0 THEN
        -- Pago anterior a docs/31 sin egreso vinculado (el backfill vinculó todos los que había).
        INSERT INTO egresos (origen, categoria, monto, descripcion, forma_pago, usuario_id, pago_proveedor_id)
        VALUES ('turno', 'pago_proveedor', -1 * v_monto, 'Reversión de pago a proveedor',
                (v_row->>'forma_pago')::forma_pago_egreso, auth.uid(), v_pago_rev_id);
      END IF;

      -- docs/58: espejo de lo que el pago movió en cuentas (neto de correcciones). Un pago en
      -- efectivo de Local no movió la cuenta Efectivo, así que su reversión tampoco la mueve.
      -- Con varios medios suma todos los movimientos del pago, por cuenta. docs/76: y por tipo.
      INSERT INTO movimientos_cuenta (cuenta_id, tipo, monto, referencia_id, usuario_id)
      SELECT mc.cuenta_id, mc.tipo, -1 * sum(mc.monto), v_pago_orig_id, auth.uid()
      FROM movimientos_cuenta mc
      WHERE mc.referencia_id = v_pago_orig_id AND mc.tipo IN ('pago_proveedor', 'sueldo')
      GROUP BY mc.cuenta_id, mc.tipo
      HAVING sum(mc.monto) <> 0;
    END IF;

    -- Las aplicaciones de la operación (plata del pago y NC usadas en ese acto) dejan de contar:
    -- los comprobantes vuelven a su saldo anterior y la NC recupera su crédito.
    UPDATE pagos_proveedor_aplicaciones
    SET revertida_at = now(), revertida_por = auth.uid()
    WHERE operacion_id = v_pago_orig_id AND revertida_at IS NULL;

  ELSIF v_auditoria.tabla_afectada = 'pagos_cliente' THEN
    -- docs/68: reversión espejo del cobro. Copia el origen (un cobro de Local revertido resta del
    -- Cierre del día en que se revierte, igual que un egreso), invierte cada medio, devuelve a la
    -- cuenta solo lo que el cobro movió (neto) y deja sin efecto sus aplicaciones.
    v_pago_orig_id := (v_row->>'id')::UUID;
    v_monto := (v_row->>'monto')::NUMERIC;
    IF v_row->>'revierte_pago_cliente_id' IS NOT NULL OR v_monto < 0 THEN
      RAISE EXCEPTION 'Esto ya es la reversión de un cobro — no se revierte de nuevo';
    END IF;
    IF EXISTS (SELECT 1 FROM pagos_cliente WHERE revierte_pago_cliente_id = v_pago_orig_id) THEN
      RAISE EXCEPTION 'Este cobro ya fue revertido';
    END IF;

    INSERT INTO pagos_cliente (cliente_id, venta_id, monto, forma_pago, usuario_id, revierte_pago_cliente_id, origen, nota,
                               ajuste_redondeo)  -- docs/71
    SELECT pc.cliente_id, pc.venta_id, -1 * pc.monto, pc.forma_pago, auth.uid(), pc.id, pc.origen, 'Reversion desde Historial',
           -1 * pc.ajuste_redondeo
    FROM pagos_cliente pc WHERE pc.id = v_pago_orig_id
    RETURNING id INTO v_pago_rev_id;
    IF v_pago_rev_id IS NULL THEN RAISE EXCEPTION 'Cobro no encontrado'; END IF;

    FOR v_medio_cli IN SELECT * FROM pagos_cliente_medios WHERE pago_cliente_id = v_pago_orig_id ORDER BY orden LOOP
      INSERT INTO pagos_cliente_medios (pago_cliente_id, forma_pago, monto, orden, revierte_medio_id, cuenta_id)
      VALUES (v_pago_rev_id, v_medio_cli.forma_pago, -1 * v_medio_cli.monto, v_medio_cli.orden, v_medio_cli.id, v_medio_cli.cuenta_id);
    END LOOP;

    INSERT INTO movimientos_cuenta (cuenta_id, tipo, monto, referencia_id, usuario_id)
    SELECT mc.cuenta_id, 'pago_cliente', -1 * sum(mc.monto), v_pago_orig_id, auth.uid()
    FROM movimientos_cuenta mc
    WHERE mc.referencia_id = v_pago_orig_id AND mc.tipo = 'pago_cliente'
    GROUP BY mc.cuenta_id
    HAVING sum(mc.monto) <> 0;

    UPDATE pagos_cliente_aplicaciones
    SET revertida_at = now(), revertida_por = auth.uid()
    WHERE pago_cliente_id = v_pago_orig_id AND revertida_at IS NULL;

  ELSIF v_auditoria.tabla_afectada = 'movimientos_cuenta' THEN
    -- docs/82: si es el movimiento de un retiro de caja, el retiro también sale de la caja del local.
    PERFORM anular_retiro_de_movimiento(v_row, 'Reversión desde Historial');
    -- Mismo efecto que eliminar_movimiento_cuenta (docs/06 RPC 13), disparado desde el Historial.
    INSERT INTO movimientos_cuenta (cuenta_id, tipo, monto, descripcion, revierte_movimiento_id, usuario_id)
    VALUES ((v_row->>'cuenta_id')::UUID, (v_row->>'tipo')::tipo_movimiento_cuenta,
            -1 * (v_row->>'monto')::NUMERIC, 'Reversión desde Historial', (v_row->>'id')::UUID, auth.uid());

  ELSE
    RAISE EXCEPTION 'Este tipo de movimiento no se revierte desde acá';
  END IF;

  INSERT INTO auditoria (tabla_afectada, registro_id, accion, valores_anteriores, usuario_id, revierte_auditoria_id, nota)
  VALUES (v_auditoria.tabla_afectada, v_auditoria.registro_id, 'reversion', v_auditoria.valores_nuevos, auth.uid(),
          p_auditoria_id, 'Reversión de movimiento (' || v_auditoria.tabla_afectada || ')');
END;
$function$;

-- ── A3. Eliminar movimiento de cuenta ──
CREATE OR REPLACE FUNCTION public.eliminar_movimiento_cuenta(p_movimiento_id uuid, p_motivo text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE v_original movimientos_cuenta%ROWTYPE; v_nuevo_id UUID;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM perfiles WHERE id = auth.uid() AND rol = 'admin' AND activo = true) THEN
    RAISE EXCEPTION 'Solo un administrador puede eliminar un movimiento de cuenta';
  END IF;
  IF p_motivo IS NULL OR trim(p_motivo) = '' THEN
    RAISE EXCEPTION 'El motivo es obligatorio para eliminar un movimiento';
  END IF;
  SELECT * INTO v_original FROM movimientos_cuenta WHERE id = p_movimiento_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Movimiento no encontrado'; END IF;
  PERFORM anular_retiro_de_movimiento(to_jsonb(v_original), 'Eliminación: ' || p_motivo);  -- docs/82
  INSERT INTO movimientos_cuenta (cuenta_id, tipo, monto, descripcion, revierte_movimiento_id, usuario_id)
  VALUES (v_original.cuenta_id, v_original.tipo, -1 * v_original.monto, 'Eliminación: ' || p_motivo, p_movimiento_id, auth.uid())
  RETURNING id INTO v_nuevo_id;
  RETURN v_nuevo_id;
END;
$function$;

-- ── A4. Editar movimiento de cuenta ──
CREATE OR REPLACE FUNCTION public.editar_movimiento_cuenta(p_movimiento_id uuid, p_monto_nuevo numeric, p_descripcion_nueva text, p_motivo text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE v_original movimientos_cuenta%ROWTYPE; v_nuevo_id UUID;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM perfiles WHERE id = auth.uid() AND rol = 'admin' AND activo = true) THEN
    RAISE EXCEPTION 'Solo un administrador puede editar un movimiento de cuenta';
  END IF;
  IF p_motivo IS NULL OR trim(p_motivo) = '' THEN
    RAISE EXCEPTION 'El motivo es obligatorio para editar un movimiento';
  END IF;
  SELECT * INTO v_original FROM movimientos_cuenta WHERE id = p_movimiento_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Movimiento no encontrado'; END IF;
  -- docs/82: el importe de un retiro vive también en la caja del local; editarlo solo acá las desacomoda.
  IF EXISTS (SELECT 1 FROM retiros_caja WHERE movimiento_cuenta_id = p_movimiento_id) THEN
    RAISE EXCEPTION 'Un retiro de caja no se edita: revertilo desde el Historial y cargalo de nuevo en la caja del local';
  END IF;
  INSERT INTO movimientos_cuenta (cuenta_id, tipo, monto, descripcion, revierte_movimiento_id, usuario_id)
  VALUES (v_original.cuenta_id, v_original.tipo, -1 * v_original.monto, 'Corrección: ' || p_motivo, p_movimiento_id, auth.uid());
  INSERT INTO movimientos_cuenta (cuenta_id, tipo, monto, descripcion, revierte_movimiento_id, usuario_id)
  VALUES (v_original.cuenta_id, v_original.tipo, p_monto_nuevo, COALESCE(p_descripcion_nueva, v_original.descripcion), p_movimiento_id, auth.uid())
  RETURNING id INTO v_nuevo_id;
  RETURN v_nuevo_id;
END;
$function$;

COMMIT;
