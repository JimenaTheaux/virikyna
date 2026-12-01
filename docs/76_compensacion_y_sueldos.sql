-- =====================================================================================
-- docs/76 — Compensación entre cuenta corriente de cliente y de proveedor + sueldos
-- =====================================================================================
-- Diagnóstico y decisiones: docs/DIAGNOSTICO_COMPENSACION_Y_SUELDOS.md (D1–D6, 2026-12-01).
--
-- Qué agrega:
--   1. proveedores.cliente_id: vínculo 1 a 1 entre un proveedor y un cliente. Se arma SOLO con
--      vincular_proveedor_cliente (admin). Un proveedor vinculado a un cliente 'interno'
--      (dueña / empleada) es un "proveedor interno": lo que se le paga es SUELDO.
--   2. compensaciones: cancela deuda del cliente (ventas a cta. cte.) contra deuda con el
--      proveedor (facturas) por el mismo monto. Se guarda como un cobro + un pago SIN medios
--      (pagos_cliente / pagos_proveedor con compensacion_id): no mueve cuentas, no crea egresos,
--      no toca cierres. Una venta interna que queda cancelada por completo se finaliza.
--   3. Sueldo: el pago a un proveedor interno se registra con egresos.categoria = 'sueldo' y
--      movimientos_cuenta.tipo = 'sueldo' (valor nuevo).
--   4. RPCs nuevas (solo admin): registrar_pago_proveedor_v4 y registrar_cobro_cliente_v2
--      (= v3 / v1 + compensación en la misma transacción), liquidar_sueldo (comprobante X de
--      servicios + compensación + pago, todo junto), revertir_compensacion,
--      vincular_proveedor_cliente, desvincular_proveedor_cliente.
--   5. clientes_saldo: una venta interna finalizada cuenta por lo que se le aplicó (antes: 0).
--      Para los datos de hoy da lo mismo: ninguna venta interna tiene aplicaciones.
--
-- Cómo se corre:
--   PARTE 0 va SOLA y fuera de transacción (ALTER TYPE … ADD VALUE no puede usarse en la misma
--   transacción). Después PARTE A. Todo es re-corrible (IF NOT EXISTS / CREATE OR REPLACE).
--   Pruebas: docs/76b_compensacion_y_sueldos_pruebas.sql, SOLO en la restauración local.
-- =====================================================================================


-- ─────────────────────────────────────────────────────────────────────────────────────
-- PARTE 0 — valor nuevo de enum (fuera de transacción)
-- ─────────────────────────────────────────────────────────────────────────────────────
ALTER TYPE tipo_movimiento_cuenta ADD VALUE IF NOT EXISTS 'sueldo';


-- ─────────────────────────────────────────────────────────────────────────────────────
-- PARTE A
-- ─────────────────────────────────────────────────────────────────────────────────────
BEGIN;

-- ── A1. Vínculo proveedor ↔ cliente ────────────────────────────────────────────────────
ALTER TABLE proveedores ADD COLUMN IF NOT EXISTS cliente_id UUID REFERENCES clientes(id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_proveedores_cliente ON proveedores (cliente_id) WHERE cliente_id IS NOT NULL;
COMMENT ON COLUMN proveedores.cliente_id IS
  'docs/76: cliente vinculado (misma persona/empresa). Solo se cambia con vincular_proveedor_cliente / desvincular_proveedor_cliente.';

-- El vínculo habilita compensar: no se toca desde la ficha (update directo) sino por RPC.
CREATE OR REPLACE FUNCTION fn_proteger_vinculo_proveedor_cliente()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
BEGIN
  IF current_setting('virikyna.vinculo_cliente', true) = 'on' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' AND NEW.cliente_id IS NOT NULL THEN
    RAISE EXCEPTION 'El vínculo con un cliente se arma desde la ficha del cliente (Vincular proveedor)';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.cliente_id IS DISTINCT FROM OLD.cliente_id THEN
    RAISE EXCEPTION 'El vínculo con un cliente se cambia desde la ficha del cliente (Vincular / Desvincular)';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_proteger_vinculo_cliente ON proveedores;
CREATE TRIGGER trg_proteger_vinculo_cliente
  BEFORE INSERT OR UPDATE ON proveedores
  FOR EACH ROW EXECUTE FUNCTION fn_proteger_vinculo_proveedor_cliente();

-- Proveedor interno = vinculado a un cliente 'interno' (dueña / empleada).
CREATE OR REPLACE FUNCTION es_proveedor_interno(p_proveedor_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT EXISTS (
    SELECT 1 FROM proveedores p JOIN clientes c ON c.id = p.cliente_id
    WHERE p.id = p_proveedor_id AND c.tipo = 'interno'
  );
$$;
REVOKE ALL ON FUNCTION es_proveedor_interno(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION es_proveedor_interno(UUID) TO authenticated, service_role;


-- ── A2. Compensaciones ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS compensaciones (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  cliente_id          UUID NOT NULL REFERENCES clientes(id),
  proveedor_id        UUID NOT NULL REFERENCES proveedores(id),
  monto               NUMERIC(12,2) NOT NULL CHECK (monto > 0),
  fecha               DATE NOT NULL DEFAULT ((now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date),
  nota                TEXT,
  -- Ventas internas que esta compensación dejó finalizadas (la reversión las vuelve a pendiente).
  ventas_finalizadas  UUID[] NOT NULL DEFAULT '{}',
  usuario_id          UUID NOT NULL REFERENCES perfiles(id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  revertida_at        TIMESTAMPTZ,
  revertida_por       UUID REFERENCES perfiles(id),
  revertida_motivo    TEXT
);
CREATE INDEX IF NOT EXISTS idx_compensaciones_cliente ON compensaciones (cliente_id);
CREATE INDEX IF NOT EXISTS idx_compensaciones_proveedor ON compensaciones (proveedor_id);

ALTER TABLE compensaciones ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS compensaciones_select ON compensaciones;
CREATE POLICY compensaciones_select ON compensaciones FOR SELECT
  USING (EXISTS (SELECT 1 FROM perfiles WHERE perfiles.id = auth.uid() AND perfiles.activo = true));
REVOKE ALL ON compensaciones FROM PUBLIC, anon, authenticated;
GRANT SELECT ON compensaciones TO authenticated;
GRANT ALL ON compensaciones TO service_role;

DROP TRIGGER IF EXISTS trg_auditoria_compensaciones ON compensaciones;
CREATE TRIGGER trg_auditoria_compensaciones
  AFTER INSERT OR UPDATE OR DELETE ON compensaciones
  FOR EACH ROW EXECUTE FUNCTION fn_auditoria_generica();

ALTER TABLE pagos_proveedor ADD COLUMN IF NOT EXISTS compensacion_id UUID REFERENCES compensaciones(id);
ALTER TABLE pagos_cliente   ADD COLUMN IF NOT EXISTS compensacion_id UUID REFERENCES compensaciones(id);
CREATE INDEX IF NOT EXISTS idx_pagos_proveedor_compensacion ON pagos_proveedor (compensacion_id) WHERE compensacion_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pagos_cliente_compensacion   ON pagos_cliente (compensacion_id)   WHERE compensacion_id IS NOT NULL;

-- docs/71 exigía forma de pago salvo en un ajuste solo. Una compensación tampoco tiene forma de
-- pago (no es plata): sin medios, con compensacion_id y sin ajuste.
ALTER TABLE pagos_proveedor DROP CONSTRAINT IF EXISTS pagos_proveedor_forma_pago_o_ajuste;
ALTER TABLE pagos_proveedor ADD CONSTRAINT pagos_proveedor_forma_pago_o_ajuste CHECK (
  forma_pago IS NOT NULL
  OR (monto = 0 AND ajuste_redondeo <> 0)
  OR (compensacion_id IS NOT NULL AND ajuste_redondeo = 0));
ALTER TABLE pagos_cliente DROP CONSTRAINT IF EXISTS pagos_cliente_forma_pago_o_ajuste;
ALTER TABLE pagos_cliente ADD CONSTRAINT pagos_cliente_forma_pago_o_ajuste CHECK (
  forma_pago IS NOT NULL
  OR (monto = 0 AND ajuste_redondeo <> 0)
  OR (compensacion_id IS NOT NULL AND ajuste_redondeo = 0));


-- ── A3. clientes_saldo: venta interna finalizada cuenta por lo aplicado ──────────────────
-- Antes una interna finalizada salía del saldo entera ("se cerró sin cobro"). Ahora una
-- finalizada cuenta por lo que se le aplicó (compensación): si se compensó por completo, suma
-- su total y la compensación lo resta (saldo 0); si se finalizó a mano sin aplicar nada, sigue
-- sin contar (como hasta ahora). El consumo interno pendiente pasa a ser lo que falta cancelar
-- de las pendientes (con 0 aplicado es lo mismo que antes).
CREATE OR REPLACE VIEW clientes_saldo WITH (security_invoker = on) AS
 SELECT c.id,
    c.razon_social,
    c.nombre_fantasia,
    c.cuit,
    c.domicilio,
    c.mail,
    c.celular,
    c.activo,
    c.saldo_inicial,
    c.created_at,
    ((c.saldo_inicial + COALESCE(vt.neto, (0)::numeric)) - COALESCE(pg.total_pagado, (0)::numeric)) AS saldo_actual,
    c.condicion_iva,
    c.tipo,
    c.perfil_id,
    COALESCE(vt.deuda_comprobantes, (0)::numeric) AS deuda_comprobantes,
    COALESCE(vt.interno_pendiente, (0)::numeric) AS consumo_interno_pendiente,
    COALESCE(ac.a_cuenta, (0)::numeric) AS a_cuenta,
    (((c.saldo_inicial + COALESCE(vt.neto, (0)::numeric)) - COALESCE(vt.interno_pendiente, (0)::numeric)) - COALESCE(pg.total_pagado, (0)::numeric)) AS saldo_cobrable,
    COALESCE(vt.comprobantes_abiertos, (0)::bigint) AS comprobantes_abiertos,
    c.saldo_inicial_fecha,
    c.saldo_inicial_usuario_id,
    u.nombre AS saldo_inicial_usuario_nombre,
    (c.saldo_inicial - COALESCE((ac.a_cuenta - ac.a_cuenta_libre), (0)::numeric)) AS saldo_inicial_pendiente,
    COALESCE(ac.a_cuenta_libre, (0)::numeric) AS a_cuenta_libre
   FROM ((((clientes c
     LEFT JOIN ( SELECT s.cliente_id,
            sum(CASE WHEN s.estado_interno = 'finalizado'::estado_venta_interna
                     THEN s.total_aplicado
                     ELSE (s.total - s.total_devuelto) END) AS neto,
            sum(s.saldo_pendiente) FILTER (WHERE (s.estado_interno IS NULL)) AS deuda_comprobantes,
            sum(s.saldo_pendiente) FILTER (WHERE (s.estado_interno = 'pendiente'::estado_venta_interna)) AS interno_pendiente,
            count(*) FILTER (WHERE (s.estado_cuenta = ANY (ARRAY['pendiente'::text, 'parcial'::text, 'a_revisar'::text]))) AS comprobantes_abiertos
           FROM ventas_cuenta_corriente_saldo s
          WHERE (s.estado <> 'anulada'::estado_comprobante)
          GROUP BY s.cliente_id) vt ON ((vt.cliente_id = c.id)))
     LEFT JOIN ( SELECT pagos_cliente.cliente_id,
            sum((pagos_cliente.monto + pagos_cliente.ajuste_redondeo)) AS total_pagado
           FROM pagos_cliente
          GROUP BY pagos_cliente.cliente_id) pg ON ((pg.cliente_id = c.id)))
     LEFT JOIN ( SELECT pagos_cliente_a_cuenta.cliente_id,
            sum(pagos_cliente_a_cuenta.a_cuenta) AS a_cuenta,
            sum(pagos_cliente_a_cuenta.a_cuenta_libre) AS a_cuenta_libre
           FROM pagos_cliente_a_cuenta
          GROUP BY pagos_cliente_a_cuenta.cliente_id) ac ON ((ac.cliente_id = c.id)))
     LEFT JOIN perfiles_publico u ON ((u.id = c.saldo_inicial_usuario_id)));


-- ── A4. Compensar (interna, la llaman v4 / cobro v2 / liquidar_sueldo) ───────────────────
CREATE OR REPLACE FUNCTION fn_compensar(
  p_cliente_id   UUID,
  p_proveedor_id UUID,
  p_monto        NUMERIC,
  p_venta_ids    UUID[] DEFAULT NULL,
  p_factura_ids  UUID[] DEFAULT NULL,
  p_fecha        DATE DEFAULT NULL,
  p_nota         TEXT DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_hoy DATE := (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date;
  v_fecha DATE := COALESCE(p_fecha, v_hoy);
  v_monto NUMERIC := ROUND(COALESCE(p_monto, 0), 2);
  v_nota TEXT := NULLIF(btrim(p_nota), '');
  v_venta_ids UUID[];
  v_factura_ids UUID[];
  v_mal RECORD;
  v_ven_ids UUID[] := '{}';
  v_ven_saldos NUMERIC[] := '{}';
  v_ven_internas BOOLEAN[] := '{}';
  v_fac_ids UUID[] := '{}';
  v_fac_saldos NUMERIC[] := '{}';
  v_plan_ven UUID[] := '{}';
  v_plan_ven_monto NUMERIC[] := '{}';
  v_plan_fac UUID[] := '{}';
  v_plan_fac_monto NUMERIC[] := '{}';
  v_finalizar UUID[] := '{}';
  v_total NUMERIC;
  v_rest NUMERIC;
  v_aplicar NUMERIC;
  v_comp_id UUID;
  v_pago_cli UUID;
  v_pago_prov UUID;
  i INT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM perfiles WHERE id = auth.uid() AND rol = 'admin' AND activo = true) THEN
    RAISE EXCEPTION 'Solo un administrador puede compensar cuentas corrientes';
  END IF;
  IF v_monto <= 0 THEN
    RAISE EXCEPTION 'El monto a compensar tiene que ser mayor a cero';
  END IF;
  IF v_fecha > v_hoy THEN
    RAISE EXCEPTION 'La fecha de la compensación no puede ser futura';
  END IF;

  -- Orden de locks: proveedor y después cliente (lo mismo en todas las RPC de docs/76).
  PERFORM 1 FROM proveedores WHERE id = p_proveedor_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Proveedor no encontrado'; END IF;
  PERFORM 1 FROM clientes WHERE id = p_cliente_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Cliente no encontrado'; END IF;
  IF NOT EXISTS (SELECT 1 FROM proveedores WHERE id = p_proveedor_id AND cliente_id = p_cliente_id) THEN
    RAISE EXCEPTION 'El proveedor y el cliente no están vinculados: solo se compensan cuentas de la misma persona';
  END IF;

  SELECT array_agg(DISTINCT x) INTO v_venta_ids FROM unnest(p_venta_ids) AS x WHERE x IS NOT NULL;
  SELECT array_agg(DISTINCT x) INTO v_factura_ids FROM unnest(p_factura_ids) AS x WHERE x IS NOT NULL;

  -- ── Lado cliente: ventas a cta. cte. con saldo (externas o internas pendientes) ──
  IF v_venta_ids IS NOT NULL THEN
    IF (SELECT count(*) FROM ventas WHERE id = ANY(v_venta_ids)) <> cardinality(v_venta_ids) THEN
      RAISE EXCEPTION 'Alguna de las ventas elegidas no existe';
    END IF;
    SELECT numero INTO v_mal FROM ventas WHERE id = ANY(v_venta_ids) AND cliente_id IS DISTINCT FROM p_cliente_id LIMIT 1;
    IF FOUND THEN RAISE EXCEPTION 'La venta N° % no es de este cliente', v_mal.numero; END IF;
    SELECT numero INTO v_mal FROM ventas_cuenta_corriente_saldo
    WHERE id = ANY(v_venta_ids)
      AND (estado = 'anulada' OR estado_interno = 'finalizado' OR saldo_pendiente <= 0) LIMIT 1;
    IF FOUND THEN RAISE EXCEPTION 'La venta N° % no tiene saldo para compensar (está saldada, finalizada o anulada)', v_mal.numero; END IF;
    SELECT numero INTO v_mal FROM ventas WHERE id = ANY(v_venta_ids) AND forma_pago <> 'cuenta_corriente' LIMIT 1;
    IF FOUND THEN RAISE EXCEPTION 'La venta N° % no es a cuenta corriente', v_mal.numero; END IF;
  END IF;

  SELECT COALESCE(array_agg(s.id ORDER BY s.created_at, s.id), '{}'),
         COALESCE(array_agg(s.saldo_pendiente ORDER BY s.created_at, s.id), '{}'),
         COALESCE(array_agg(s.estado_interno IS NOT NULL ORDER BY s.created_at, s.id), '{}')
  INTO v_ven_ids, v_ven_saldos, v_ven_internas
  FROM ventas_cuenta_corriente_saldo s
  WHERE s.cliente_id = p_cliente_id
    AND s.estado <> 'anulada'
    AND s.estado_interno IS DISTINCT FROM 'finalizado'
    AND s.saldo_pendiente > 0
    AND (v_venta_ids IS NULL OR s.id = ANY(v_venta_ids));

  SELECT COALESCE(sum(x), 0) INTO v_total FROM unnest(v_ven_saldos) AS x;
  IF v_total < v_monto THEN
    RAISE EXCEPTION 'Las ventas a compensar suman % y se quiere compensar %',
      formato_pesos(v_total), formato_pesos(v_monto);
  END IF;

  -- ── Lado proveedor: comprobantes con saldo (no NC, no anulados) ──
  IF v_factura_ids IS NOT NULL THEN
    IF (SELECT count(*) FROM facturas_compra WHERE id = ANY(v_factura_ids)) <> cardinality(v_factura_ids) THEN
      RAISE EXCEPTION 'Alguno de los comprobantes elegidos no existe';
    END IF;
    SELECT numero_comprobante INTO v_mal FROM facturas_compra
    WHERE id = ANY(v_factura_ids) AND (proveedor_id <> p_proveedor_id OR anulada OR tipo_comprobante = 'nota_credito') LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'El comprobante % no se puede compensar (es de otro proveedor, está anulado o es una nota de crédito)',
        COALESCE(v_mal.numero_comprobante, 'sin número');
    END IF;
  END IF;

  SELECT COALESCE(array_agg(d.id ORDER BY d.fecha_comprobante, d.created_at, d.id), '{}'),
         COALESCE(array_agg(d.saldo ORDER BY d.fecha_comprobante, d.created_at, d.id), '{}')
  INTO v_fac_ids, v_fac_saldos
  FROM (
    SELECT fc.id, fc.fecha_comprobante, fc.created_at,
           fc.total - COALESCE((SELECT SUM(a.monto) FROM pagos_proveedor_aplicaciones a
                                WHERE a.factura_compra_id = fc.id AND a.revertida_at IS NULL), 0) AS saldo
    FROM facturas_compra fc
    WHERE fc.proveedor_id = p_proveedor_id
      AND NOT fc.anulada
      AND fc.tipo_comprobante <> 'nota_credito'
      AND (v_factura_ids IS NULL OR fc.id = ANY(v_factura_ids))
  ) d
  WHERE d.saldo > 0;

  SELECT COALESCE(sum(x), 0) INTO v_total FROM unnest(v_fac_saldos) AS x;
  IF v_total < v_monto THEN
    RAISE EXCEPTION 'Los comprobantes del proveedor a compensar suman % y se quiere compensar %',
      formato_pesos(v_total), formato_pesos(v_monto);
  END IF;

  -- ── Reparto, más viejos primero en cada lado ──
  v_rest := v_monto;
  i := 1;
  WHILE i <= cardinality(v_ven_ids) AND v_rest > 0 LOOP
    v_aplicar := LEAST(v_ven_saldos[i], v_rest);
    v_plan_ven := array_append(v_plan_ven, v_ven_ids[i]);
    v_plan_ven_monto := array_append(v_plan_ven_monto, v_aplicar);
    -- Una venta interna que queda en 0 se finaliza (la dueña ya no la edita: tiene aplicaciones).
    IF v_ven_internas[i] AND v_aplicar = v_ven_saldos[i] THEN
      v_finalizar := array_append(v_finalizar, v_ven_ids[i]);
    END IF;
    v_rest := v_rest - v_aplicar;
    i := i + 1;
  END LOOP;

  v_rest := v_monto;
  i := 1;
  WHILE i <= cardinality(v_fac_ids) AND v_rest > 0 LOOP
    v_aplicar := LEAST(v_fac_saldos[i], v_rest);
    v_plan_fac := array_append(v_plan_fac, v_fac_ids[i]);
    v_plan_fac_monto := array_append(v_plan_fac_monto, v_aplicar);
    v_rest := v_rest - v_aplicar;
    i := i + 1;
  END LOOP;

  -- ── Escritura ──
  INSERT INTO compensaciones (cliente_id, proveedor_id, monto, fecha, nota, ventas_finalizadas, usuario_id)
  VALUES (p_cliente_id, p_proveedor_id, v_monto, v_fecha, v_nota, v_finalizar, auth.uid())
  RETURNING id INTO v_comp_id;

  INSERT INTO pagos_cliente (cliente_id, venta_id, monto, forma_pago, usuario_id, origen, fecha, nota, ajuste_redondeo, compensacion_id)
  VALUES (p_cliente_id,
          CASE WHEN cardinality(v_plan_ven) = 1 THEN v_plan_ven[1] END,  -- deprecated
          v_monto, NULL, auth.uid(), 'general', v_fecha,
          COALESCE(v_nota, 'Compensacion con cuenta de proveedor'), 0, v_comp_id)
  RETURNING id INTO v_pago_cli;

  INSERT INTO pagos_cliente_aplicaciones (pago_cliente_id, venta_id, monto, operacion_id, usuario_id)
  SELECT v_pago_cli, t.doc, t.monto, v_pago_cli, auth.uid()
  FROM unnest(v_plan_ven, v_plan_ven_monto) AS t(doc, monto);

  INSERT INTO pagos_proveedor (proveedor_id, factura_compra_id, monto, forma_pago, usuario_id, fecha, nota, ajuste_redondeo, compensacion_id)
  VALUES (p_proveedor_id,
          CASE WHEN cardinality(v_plan_fac) = 1 THEN v_plan_fac[1] END,  -- deprecated
          v_monto, NULL, auth.uid(), v_fecha,
          COALESCE(v_nota, 'Compensacion con cuenta corriente del cliente'), 0, v_comp_id)
  RETURNING id INTO v_pago_prov;

  INSERT INTO pagos_proveedor_aplicaciones (factura_compra_id, monto, pago_proveedor_id, nota_credito_id, operacion_id, usuario_id)
  SELECT t.doc, t.monto, v_pago_prov, NULL, v_pago_prov, auth.uid()
  FROM unnest(v_plan_fac, v_plan_fac_monto) AS t(doc, monto);

  IF cardinality(v_finalizar) > 0 THEN
    UPDATE ventas
    SET estado_interno = 'finalizado', finalizada_at = now(), finalizada_por = auth.uid(), version = version + 1
    WHERE id = ANY(v_finalizar) AND estado_interno = 'pendiente';
  END IF;

  RETURN v_comp_id;
END;
$$;
REVOKE ALL ON FUNCTION fn_compensar(UUID, UUID, NUMERIC, UUID[], UUID[], DATE, TEXT) FROM PUBLIC, anon, authenticated;


-- ── A5. Revertir una compensación (los dos lados juntos) ─────────────────────────────────
CREATE OR REPLACE FUNCTION revertir_compensacion(p_compensacion_id UUID, p_motivo TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_comp compensaciones%ROWTYPE;
  v_motivo TEXT := NULLIF(btrim(p_motivo), '');
  v_pago_cli UUID;
  v_pago_prov UUID;
  v_reabiertas UUID[] := '{}';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM perfiles WHERE id = auth.uid() AND rol = 'admin' AND activo = true) THEN
    RAISE EXCEPTION 'Solo un administrador puede revertir una compensación';
  END IF;
  IF v_motivo IS NULL THEN
    RAISE EXCEPTION 'El motivo es obligatorio para revertir una compensación';
  END IF;

  SELECT * INTO v_comp FROM compensaciones WHERE id = p_compensacion_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Compensación no encontrada'; END IF;

  PERFORM 1 FROM proveedores WHERE id = v_comp.proveedor_id FOR UPDATE;
  PERFORM 1 FROM clientes WHERE id = v_comp.cliente_id FOR UPDATE;
  SELECT * INTO v_comp FROM compensaciones WHERE id = p_compensacion_id FOR UPDATE;
  IF v_comp.revertida_at IS NOT NULL THEN
    RAISE EXCEPTION 'Esta compensación ya fue revertida';
  END IF;

  SELECT id INTO v_pago_cli FROM pagos_cliente
  WHERE compensacion_id = p_compensacion_id AND revierte_pago_cliente_id IS NULL;
  SELECT id INTO v_pago_prov FROM pagos_proveedor
  WHERE compensacion_id = p_compensacion_id AND revierte_pago_proveedor_id IS NULL;

  -- Espejos negativos (como revertir_movimiento): los saldos vuelven y los pagos dejan de estar vigentes.
  INSERT INTO pagos_cliente (cliente_id, venta_id, monto, forma_pago, usuario_id, revierte_pago_cliente_id, origen, fecha, nota,
                             ajuste_redondeo, compensacion_id)
  SELECT cliente_id, venta_id, -1 * monto, NULL, auth.uid(), id, origen,
         (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date,
         'Reversion de compensacion: ' || v_motivo, 0, p_compensacion_id
  FROM pagos_cliente WHERE id = v_pago_cli;

  INSERT INTO pagos_proveedor (proveedor_id, factura_compra_id, monto, forma_pago, usuario_id, revierte_pago_proveedor_id, fecha, nota,
                               ajuste_redondeo, compensacion_id)
  SELECT proveedor_id, factura_compra_id, -1 * monto, NULL, auth.uid(), id,
         (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date,
         'Reversion de compensacion: ' || v_motivo, 0, p_compensacion_id
  FROM pagos_proveedor WHERE id = v_pago_prov;

  UPDATE pagos_cliente_aplicaciones SET revertida_at = now(), revertida_por = auth.uid()
  WHERE pago_cliente_id = v_pago_cli AND revertida_at IS NULL;
  UPDATE pagos_proveedor_aplicaciones SET revertida_at = now(), revertida_por = auth.uid()
  WHERE operacion_id = v_pago_prov AND revertida_at IS NULL;

  -- Las internas que finalizó esta compensación vuelven a pendiente (si siguen finalizadas y no
  -- les queda otra aplicación vigente: si no, quedan como están).
  WITH r AS (
    UPDATE ventas v
    SET estado_interno = 'pendiente', finalizada_at = NULL, finalizada_por = NULL, version = v.version + 1
    WHERE v.id = ANY(v_comp.ventas_finalizadas)
      AND v.estado_interno = 'finalizado'
      AND NOT EXISTS (SELECT 1 FROM pagos_cliente_aplicaciones a WHERE a.venta_id = v.id AND a.revertida_at IS NULL)
    RETURNING v.id
  )
  SELECT COALESCE(array_agg(id), '{}') INTO v_reabiertas FROM r;

  UPDATE compensaciones
  SET revertida_at = now(), revertida_por = auth.uid(), revertida_motivo = v_motivo
  WHERE id = p_compensacion_id;

  RETURN jsonb_build_object('compensacion_id', p_compensacion_id, 'monto', v_comp.monto,
                            'ventas_reabiertas', to_jsonb(v_reabiertas));
END;
$$;
REVOKE ALL ON FUNCTION revertir_compensacion(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION revertir_compensacion(UUID, TEXT) TO authenticated, service_role;


-- ── A6. Quitar una aplicación suelta: no en una compensación ─────────────────────────────
CREATE OR REPLACE FUNCTION public.desaplicar_cobro(p_aplicacion_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_apl pagos_cliente_aplicaciones%ROWTYPE;
  v_cliente_id UUID;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM perfiles WHERE id = auth.uid() AND rol = 'admin' AND activo = true) THEN
    RAISE EXCEPTION 'Solo un administrador puede quitar una aplicación de cobro';
  END IF;
  SELECT pc.cliente_id INTO v_cliente_id
  FROM pagos_cliente_aplicaciones a JOIN pagos_cliente pc ON pc.id = a.pago_cliente_id
  WHERE a.id = p_aplicacion_id;
  IF v_cliente_id IS NULL THEN RAISE EXCEPTION 'Aplicación no encontrada'; END IF;
  -- docs/76: los dos lados de una compensación van juntos.
  IF EXISTS (SELECT 1 FROM pagos_cliente_aplicaciones a JOIN pagos_cliente pc ON pc.id = a.pago_cliente_id
             WHERE a.id = p_aplicacion_id AND pc.compensacion_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Es parte de una compensación: revertí la compensación entera';
  END IF;

  PERFORM 1 FROM clientes WHERE id = v_cliente_id FOR UPDATE;
  SELECT * INTO v_apl FROM pagos_cliente_aplicaciones WHERE id = p_aplicacion_id FOR UPDATE;
  IF v_apl.revertida_at IS NOT NULL THEN RAISE EXCEPTION 'Esta aplicación ya se había quitado'; END IF;

  UPDATE pagos_cliente_aplicaciones SET revertida_at = now(), revertida_por = auth.uid()
  WHERE id = p_aplicacion_id AND revertida_at IS NULL;

  RETURN jsonb_build_object('id', v_apl.id, 'venta_id', v_apl.venta_id, 'monto', v_apl.monto,
                            'pago_cliente_id', v_apl.pago_cliente_id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.desaplicar_pago(p_aplicacion_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_apl pagos_proveedor_aplicaciones%ROWTYPE;
  v_proveedor_id UUID;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM perfiles WHERE id = auth.uid() AND rol = 'admin' AND activo = true) THEN
    RAISE EXCEPTION 'Solo un administrador puede quitar una aplicación de pago';
  END IF;

  SELECT fc.proveedor_id INTO v_proveedor_id
  FROM pagos_proveedor_aplicaciones a JOIN facturas_compra fc ON fc.id = a.factura_compra_id
  WHERE a.id = p_aplicacion_id;
  IF v_proveedor_id IS NULL THEN
    RAISE EXCEPTION 'Aplicación no encontrada';
  END IF;
  -- docs/76: los dos lados de una compensación van juntos.
  IF EXISTS (SELECT 1 FROM pagos_proveedor_aplicaciones a JOIN pagos_proveedor pp ON pp.id = a.pago_proveedor_id
             WHERE a.id = p_aplicacion_id AND pp.compensacion_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Es parte de una compensación: revertí la compensación entera';
  END IF;

  -- Mismo lock que v2 y aplicar_pagos_a_cuenta.
  PERFORM 1 FROM proveedores WHERE id = v_proveedor_id FOR UPDATE;

  SELECT * INTO v_apl FROM pagos_proveedor_aplicaciones WHERE id = p_aplicacion_id FOR UPDATE;
  IF v_apl.revertida_at IS NOT NULL THEN
    RAISE EXCEPTION 'Esta aplicación ya se había quitado';
  END IF;

  UPDATE pagos_proveedor_aplicaciones
  SET revertida_at = now(), revertida_por = auth.uid()
  WHERE id = p_aplicacion_id AND revertida_at IS NULL;

  RETURN jsonb_build_object(
    'id', v_apl.id,
    'factura_compra_id', v_apl.factura_compra_id,
    'monto', v_apl.monto,
    'fuente', CASE WHEN v_apl.nota_credito_id IS NULL THEN 'pago' ELSE 'nota_credito' END,
    'pago_proveedor_id', v_apl.pago_proveedor_id,
    'nota_credito_id', v_apl.nota_credito_id
  );
END;
$function$;


-- ── A7. registrar_pago_proveedor_v3: categoría Sueldo para proveedores internos ──────────
-- Igual que docs/71 salvo: v_interno → egresos.categoria 'sueldo', descripción "Sueldo — <nombre>",
-- movimientos_cuenta.tipo 'sueldo' (con la misma descripción).
CREATE OR REPLACE FUNCTION public.registrar_pago_proveedor_v3(p_proveedor_id uuid, p_medios jsonb, p_factura_ids uuid[] DEFAULT NULL::uuid[], p_nota_credito_ids uuid[] DEFAULT NULL::uuid[], p_origen origen_egreso DEFAULT 'turno'::origen_egreso, p_cierre_caja_id uuid DEFAULT NULL::uuid, p_fecha date DEFAULT NULL::date, p_nota text DEFAULT NULL::text, p_monto numeric DEFAULT NULL::numeric, p_ajuste_redondeo numeric DEFAULT 0)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_fecha DATE := COALESCE(p_fecha, (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date);
  v_nota TEXT := NULLIF(trim(p_nota), '');
  v_ajuste NUMERIC := ROUND(COALESCE(p_ajuste_redondeo, 0), 2);  -- docs/71
  -- Medios ya validados (en orden).
  v_m_medio forma_pago_egreso[] := '{}';
  v_m_monto NUMERIC[] := '{}';
  v_m_numero TEXT[] := '{}';
  v_m_banco TEXT[] := '{}';
  v_m_salida DATE[] := '{}';
  v_m_pago DATE[] := '{}';
  v_m_ids UUID[] := '{}';
  v_elem jsonb;
  v_medio_txt text;
  v_medio forma_pago_egreso;
  v_m_val NUMERIC;
  v_es_cheque BOOLEAN;
  v_num TEXT;
  v_sal DATE;
  v_pag DATE;
  v_cant INT := 0;
  v_monto NUMERIC := 0;
  v_forma_cabecera forma_pago_egreso;
  v_medio_id UUID;
  v_desc TEXT;
  v_factura_ids UUID[];
  v_nc_ids UUID[];
  v_mal facturas_compra%ROWTYPE;
  v_doc_ids UUID[] := '{}';
  v_doc_saldos NUMERIC[] := '{}';
  v_nc_orden UUID[] := '{}';
  v_nc_disp NUMERIC[] := '{}';
  v_plan_doc UUID[] := '{}';
  v_plan_monto NUMERIC[] := '{}';
  v_plan_nc UUID[] := '{}';
  v_pago_docs UUID[] := '{}';
  v_n INT;
  v_m INT;
  i INT;
  j INT;
  v_aplicar NUMERIC;
  v_total_nc NUMERIC := 0;
  v_rest NUMERIC;
  v_pago_id UUID;
  v_interno BOOLEAN;        -- docs/76
  v_nombre TEXT;            -- docs/76
  v_desc_mov TEXT;          -- docs/76
BEGIN
  IF NOT EXISTS (SELECT 1 FROM perfiles WHERE id = auth.uid() AND activo = true) THEN
    RAISE EXCEPTION 'Usuario no autorizado';
  END IF;
  -- Mismo criterio que registrar_egreso_general: origen 'general' (Gestión) es solo admin.
  IF p_origen = 'general' AND NOT EXISTS (
    SELECT 1 FROM perfiles WHERE id = auth.uid() AND rol = 'admin' AND activo = true
  ) THEN
    RAISE EXCEPTION 'Solo un administrador puede registrar un pago de origen general';
  END IF;

  -- ── Medios ──
  IF p_medios IS NOT NULL AND jsonb_typeof(p_medios) <> 'array' THEN
    RAISE EXCEPTION 'Los medios de pago tienen que venir como lista';
  END IF;
  FOR v_elem IN SELECT e FROM jsonb_array_elements(COALESCE(p_medios, '[]'::jsonb)) AS e LOOP
    v_cant := v_cant + 1;
    v_medio_txt := v_elem->>'medio';
    IF v_medio_txt IS NULL OR v_medio_txt NOT IN ('efectivo', 'transferencia', 'cheque', 'echeq') THEN
      RAISE EXCEPTION 'Medio de pago % no válido (efectivo, transferencia, cheque o echeq)', COALESCE(v_medio_txt, 'vacío');
    END IF;
    v_medio := v_medio_txt::forma_pago_egreso;
    BEGIN
      v_m_val := round((v_elem->>'monto')::numeric, 2);
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'El monto del medio % no es un número', v_cant;
    END;
    IF v_m_val IS NULL OR v_m_val <= 0 THEN
      RAISE EXCEPTION 'Cada medio tiene que tener un monto mayor a cero (medio %)', v_cant;
    END IF;
    v_es_cheque := v_medio IN ('cheque', 'echeq');
    v_num := NULL; v_sal := NULL; v_pag := NULL;
    IF v_es_cheque THEN
      v_num := NULLIF(trim(v_elem->>'numero'), '');
      IF v_num IS NULL THEN
        RAISE EXCEPTION 'El número de cheque es obligatorio';
      END IF;
      v_pag := NULLIF(v_elem->>'fecha_pago', '')::date;
      IF v_pag IS NULL THEN
        RAISE EXCEPTION 'La fecha de pago del cheque % es obligatoria', v_num;
      END IF;
      v_sal := COALESCE(NULLIF(v_elem->>'fecha_salida', '')::date, v_fecha);
      IF v_pag < v_sal THEN
        RAISE EXCEPTION 'El cheque % se cobra antes de la fecha de salida', v_num;
      END IF;
      IF COALESCE((v_elem->>'propio')::boolean, true) = false THEN
        RAISE EXCEPTION 'Por ahora solo se registran cheques propios';
      END IF;
    END IF;
    v_m_medio := array_append(v_m_medio, v_medio);
    v_m_monto := array_append(v_m_monto, v_m_val);
    v_m_numero := array_append(v_m_numero, v_num);
    v_m_banco := array_append(v_m_banco, CASE WHEN v_es_cheque THEN NULLIF(trim(v_elem->>'banco'), '') END);
    v_m_salida := array_append(v_m_salida, v_sal);
    v_m_pago := array_append(v_m_pago, v_pag);
    v_monto := v_monto + v_m_val;
  END LOOP;

  IF p_monto IS NOT NULL AND round(p_monto, 2) <> v_monto THEN
    RAISE EXCEPTION 'La suma de los medios (%) no coincide con el total del pago (%)', v_monto, round(p_monto, 2);
  END IF;

  SELECT array_agg(DISTINCT x) INTO v_factura_ids FROM unnest(p_factura_ids) AS x WHERE x IS NOT NULL;
  SELECT array_agg(DISTINCT x) INTO v_nc_ids FROM unnest(p_nota_credito_ids) AS x WHERE x IS NOT NULL;

  -- docs/71: un ajuste positivo solo (sin plata) también es un pago válido.
  IF v_monto = 0 AND v_nc_ids IS NULL AND v_ajuste <= 0 THEN
    RAISE EXCEPTION 'Ingresá un monto mayor a cero o elegí una nota de crédito para aplicar';
  END IF;
  IF v_ajuste < 0 AND v_monto + v_ajuste <= 0 THEN
    RAISE EXCEPTION 'El ajuste por redondeo (%) no puede ser mayor que lo que se paga (%)',
      formato_pesos(v_ajuste), formato_pesos(v_monto);
  END IF;

  -- Serializa los pagos de un mismo proveedor: dos cajas pagando la misma factura a la vez no
  -- pueden leer el mismo saldo y sobrepagarla.
  PERFORM 1 FROM proveedores WHERE id = p_proveedor_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Proveedor no encontrado';
  END IF;

  -- docs/76: pago a una dueña / empleada = sueldo.
  v_interno := es_proveedor_interno(p_proveedor_id);
  SELECT razon_social INTO v_nombre FROM proveedores WHERE id = p_proveedor_id;

  -- ── Validación de comprobantes a pagar (igual que v2) ──
  IF v_factura_ids IS NOT NULL THEN
    IF (SELECT count(*) FROM facturas_compra WHERE id = ANY(v_factura_ids)) <> cardinality(v_factura_ids) THEN
      RAISE EXCEPTION 'Alguno de los comprobantes elegidos no existe';
    END IF;
    SELECT * INTO v_mal FROM facturas_compra WHERE id = ANY(v_factura_ids) AND proveedor_id <> p_proveedor_id LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'El comprobante % no es de este proveedor', COALESCE(v_mal.numero_comprobante, 'sin número');
    END IF;
    SELECT * INTO v_mal FROM facturas_compra WHERE id = ANY(v_factura_ids) AND anulada LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'El comprobante % está anulado, no se le registran pagos', COALESCE(v_mal.numero_comprobante, 'sin número');
    END IF;
    SELECT * INTO v_mal FROM facturas_compra WHERE id = ANY(v_factura_ids) AND tipo_comprobante = 'nota_credito' LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'El comprobante % es una nota de crédito: se aplica como crédito, no se paga', COALESCE(v_mal.numero_comprobante, 'sin número');
    END IF;
  END IF;

  -- ── Validación de notas de crédito (igual que v2) ──
  IF v_nc_ids IS NOT NULL THEN
    IF (SELECT count(*) FROM facturas_compra WHERE id = ANY(v_nc_ids)) <> cardinality(v_nc_ids) THEN
      RAISE EXCEPTION 'Alguna de las notas de crédito elegidas no existe';
    END IF;
    SELECT * INTO v_mal FROM facturas_compra WHERE id = ANY(v_nc_ids) AND proveedor_id <> p_proveedor_id LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'La nota de crédito % no es de este proveedor', COALESCE(v_mal.numero_comprobante, 'sin número');
    END IF;
    SELECT * INTO v_mal FROM facturas_compra WHERE id = ANY(v_nc_ids) AND anulada LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'La nota de crédito % está anulada', COALESCE(v_mal.numero_comprobante, 'sin número');
    END IF;
    SELECT * INTO v_mal FROM facturas_compra WHERE id = ANY(v_nc_ids) AND tipo_comprobante <> 'nota_credito' LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'El comprobante % no es una nota de crédito', COALESCE(v_mal.numero_comprobante, 'sin número');
    END IF;
  END IF;

  -- ── Comprobantes a cancelar: los elegidos, o todos los pendientes; más viejos primero ──
  SELECT COALESCE(array_agg(d.id ORDER BY d.fecha_comprobante, d.created_at, d.id), '{}'),
         COALESCE(array_agg(d.saldo ORDER BY d.fecha_comprobante, d.created_at, d.id), '{}')
  INTO v_doc_ids, v_doc_saldos
  FROM (
    SELECT fc.id, fc.fecha_comprobante, fc.created_at,
           fc.total - COALESCE((SELECT SUM(a.monto) FROM pagos_proveedor_aplicaciones a
                                WHERE a.factura_compra_id = fc.id AND a.revertida_at IS NULL), 0) AS saldo
    FROM facturas_compra fc
    WHERE fc.proveedor_id = p_proveedor_id
      AND NOT fc.anulada
      AND fc.tipo_comprobante <> 'nota_credito'
      AND (v_factura_ids IS NULL OR fc.id = ANY(v_factura_ids))
  ) d
  WHERE d.saldo > 0;
  v_n := cardinality(v_doc_ids);

  -- ── NC con crédito disponible, más viejas primero ──
  IF v_nc_ids IS NOT NULL THEN
    SELECT COALESCE(array_agg(d.id ORDER BY d.fecha_comprobante, d.created_at, d.id), '{}'),
           COALESCE(array_agg(d.disp ORDER BY d.fecha_comprobante, d.created_at, d.id), '{}')
    INTO v_nc_orden, v_nc_disp
    FROM (
      SELECT fc.id, fc.fecha_comprobante, fc.created_at,
             fc.total - COALESCE((SELECT SUM(a.monto) FROM pagos_proveedor_aplicaciones a
                                  WHERE a.nota_credito_id = fc.id AND a.revertida_at IS NULL), 0) AS disp
      FROM facturas_compra fc
      WHERE fc.id = ANY(v_nc_ids)
    ) d
    WHERE d.disp > 0;
  END IF;
  v_m := cardinality(v_nc_orden);

  -- ── Paso 1: crédito de NC contra los comprobantes ──
  i := 1;
  j := 1;
  WHILE i <= v_n AND j <= v_m LOOP
    v_aplicar := LEAST(v_doc_saldos[i], v_nc_disp[j]);
    v_plan_doc := array_append(v_plan_doc, v_doc_ids[i]);
    v_plan_monto := array_append(v_plan_monto, v_aplicar);
    v_plan_nc := array_append(v_plan_nc, v_nc_orden[j]);
    v_doc_saldos[i] := v_doc_saldos[i] - v_aplicar;
    v_nc_disp[j] := v_nc_disp[j] - v_aplicar;
    v_total_nc := v_total_nc + v_aplicar;
    IF v_doc_saldos[i] <= 0 THEN i := i + 1; END IF;
    IF v_nc_disp[j] <= 0 THEN j := j + 1; END IF;
  END LOOP;

  IF v_monto = 0 AND v_ajuste = 0 AND v_total_nc = 0 THEN
    RAISE EXCEPTION 'No hay saldo pendiente al que aplicar la nota de crédito';
  END IF;

  -- ── Paso 2: repartir lo que cancela el pago (plata + ajuste, docs/71), más viejos primero.
  --    Lo que sobra queda a cuenta ──
  v_rest := v_monto + v_ajuste;
  i := 1;
  WHILE i <= v_n AND v_rest > 0 LOOP
    v_aplicar := LEAST(v_doc_saldos[i], v_rest);
    IF v_aplicar > 0 THEN
      v_plan_doc := array_append(v_plan_doc, v_doc_ids[i]);
      v_plan_monto := array_append(v_plan_monto, v_aplicar);
      v_plan_nc := array_append(v_plan_nc, NULL::UUID);
      v_pago_docs := array_append(v_pago_docs, v_doc_ids[i]);
      v_doc_saldos[i] := v_doc_saldos[i] - v_aplicar;
      v_rest := v_rest - v_aplicar;
    END IF;
    i := i + 1;
  END LOOP;

  -- docs/71: un ajuste positivo da por pagados centavos que faltaron; si sobra, crearía saldo a
  -- favor sin plata que lo respalde.
  IF v_ajuste > 0 AND v_rest > 0 THEN
    RAISE EXCEPTION 'El ajuste por redondeo tiene que quedar aplicado a comprobantes: con este pago sobran % (no hay tanto saldo pendiente)',
      formato_pesos(v_rest);
  END IF;

  -- ── Escritura ──
  -- Sin medios (solo NC) la cabecera queda en efectivo, como hacía v2 con monto 0.
  -- docs/71: un ajuste solo (sin plata ni NC) no tiene forma de pago.
  v_forma_cabecera := CASE WHEN v_cant = 0 AND v_total_nc = 0 THEN NULL
                           WHEN v_cant = 0 THEN 'efectivo'::forma_pago_egreso
                           WHEN v_cant = 1 THEN v_m_medio[1]
                           ELSE 'mixto'::forma_pago_egreso END;

  INSERT INTO pagos_proveedor (
    proveedor_id, factura_compra_id, monto, forma_pago, usuario_id, fecha, nota,
    cheque_numero, cheque_fecha_salida, cheque_fecha_vencimiento,
    ajuste_redondeo  -- docs/71
  )
  VALUES (
    p_proveedor_id,
    -- deprecated: solo si todo el pago cancela una única factura (compatibilidad con las pantallas actuales)
    CASE WHEN cardinality(v_pago_docs) = 1 AND v_rest = 0 THEN v_pago_docs[1] END,
    v_monto, v_forma_cabecera, auth.uid(), v_fecha, v_nota,
    -- Con un solo cheque, también en la cabecera: lo leen las apps que no conocen los medios.
    CASE WHEN v_cant = 1 AND v_m_medio[1] IN ('cheque', 'echeq') THEN v_m_numero[1] END,
    CASE WHEN v_cant = 1 AND v_m_medio[1] IN ('cheque', 'echeq') THEN v_m_salida[1] END,
    CASE WHEN v_cant = 1 AND v_m_medio[1] IN ('cheque', 'echeq') THEN v_m_pago[1] END,
    v_ajuste
  )
  RETURNING id INTO v_pago_id;

  INSERT INTO pagos_proveedor_aplicaciones
    (factura_compra_id, monto, pago_proveedor_id, nota_credito_id, operacion_id, usuario_id)
  SELECT t.doc, t.monto, CASE WHEN t.nc IS NULL THEN v_pago_id END, t.nc, v_pago_id, auth.uid()
  FROM unnest(v_plan_doc, v_plan_monto, v_plan_nc) AS t(doc, monto, nc);

  v_desc_mov := CASE WHEN v_interno THEN 'Sueldo — ' || v_nombre || COALESCE(' — ' || v_nota, '') END;

  FOR i IN 1 .. v_cant LOOP
    INSERT INTO pagos_proveedor_medios (pago_proveedor_id, medio, monto, numero, banco, fecha_salida, fecha_pago, orden)
    VALUES (v_pago_id, v_m_medio[i], v_m_monto[i], v_m_numero[i], v_m_banco[i], v_m_salida[i], v_m_pago[i], i)
    RETURNING id INTO v_medio_id;
    v_m_ids := array_append(v_m_ids, v_medio_id);

    -- Con varios medios, el egreso dice cuál es (Egresos y el cierre lo listan por renglón).
    -- docs/76: a una dueña / empleada, "Sueldo — <nombre>".
    v_desc := CASE WHEN v_interno THEN 'Sueldo — ' || v_nombre ELSE 'Pago a proveedor' END
      || COALESCE(' — ' || v_nota, '') ||
      CASE WHEN v_cant > 1 THEN ' (' ||
        CASE v_m_medio[i] WHEN 'efectivo' THEN 'efectivo' WHEN 'transferencia' THEN 'transferencia'
          WHEN 'cheque' THEN 'cheque N° ' || v_m_numero[i] ELSE 'echeq N° ' || v_m_numero[i] END || ')'
      ELSE '' END;

    INSERT INTO egresos (cierre_caja_id, origen, categoria, monto, descripcion, forma_pago, usuario_id, fecha,
                         pago_proveedor_id, pago_proveedor_medio_id)
    VALUES (p_cierre_caja_id, p_origen,
            CASE WHEN v_interno THEN 'sueldo'::categoria_egreso ELSE 'pago_proveedor'::categoria_egreso END,
            v_m_monto[i], v_desc,
            v_m_medio[i], auth.uid(), v_fecha, v_pago_id, v_medio_id);

    -- Cheque y echeq no impactan cuentas (no son plata líquida al registrarse — docs/15).
    -- docs/58: el efectivo de Local (origen 'turno') sale del cajón y queda en el Cierre Z; la cuenta
    -- Efectivo (Caja Gestión) solo baja con lo que paga Gestión. La transferencia sale del banco igual.
    IF v_m_medio[i] = 'transferencia' OR (v_m_medio[i] = 'efectivo' AND p_origen = 'general') THEN
      INSERT INTO movimientos_cuenta (cuenta_id, tipo, monto, descripcion, referencia_id, usuario_id)
      SELECT cuenta_id,
             CASE WHEN v_interno THEN 'sueldo'::tipo_movimiento_cuenta ELSE 'pago_proveedor'::tipo_movimiento_cuenta END,
             -abs(v_m_monto[i]), v_desc_mov, v_pago_id, auth.uid()
      FROM cuenta_forma_pago WHERE forma_pago = v_m_medio[i]::text::forma_pago_venta;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'pago_id', v_pago_id,
    'monto', v_monto,
    'ajuste_redondeo', v_ajuste,  -- docs/71
    'aplicado_pago', v_monto + v_ajuste - v_rest,
    'aplicado_nota_credito', v_total_nc,
    'a_cuenta', v_rest,
    'medios', to_jsonb(v_m_ids),
    'aplicaciones', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'id', a.id,
               'factura_compra_id', a.factura_compra_id,
               'monto', a.monto,
               'fuente', CASE WHEN a.nota_credito_id IS NULL THEN 'pago' ELSE 'nota_credito' END,
               'nota_credito_id', a.nota_credito_id
             ) ORDER BY a.created_at, a.id)
      FROM pagos_proveedor_aplicaciones a
      WHERE a.operacion_id = v_pago_id
    ), '[]'::jsonb)
  );
END;
$function$;


-- ── A8. Pago con compensación ───────────────────────────────────────────────────────────
-- p_compensacion = {"monto": n, "venta_ids": [...]} (venta_ids opcional: sin lista, las más viejas).
-- Primero compensa contra los comprobantes elegidos (p_factura_ids) y después paga el resto con
-- los medios (v3). Todo en una transacción: si algo falla, no queda nada.
CREATE OR REPLACE FUNCTION registrar_pago_proveedor_v4(
  p_proveedor_id      UUID,
  p_medios            JSONB,
  p_factura_ids       UUID[] DEFAULT NULL,
  p_nota_credito_ids  UUID[] DEFAULT NULL,
  p_origen            origen_egreso DEFAULT 'turno',
  p_cierre_caja_id    UUID DEFAULT NULL,
  p_fecha             DATE DEFAULT NULL,
  p_nota              TEXT DEFAULT NULL,
  p_monto             NUMERIC DEFAULT NULL,
  p_ajuste_redondeo   NUMERIC DEFAULT 0,
  p_compensacion      JSONB DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_comp_monto NUMERIC := 0;
  v_comp_id UUID;
  v_cliente_id UUID;
  v_venta_ids UUID[];
  v_pago JSONB;
  v_hay_pago BOOLEAN;
BEGIN
  IF p_compensacion IS NOT NULL AND jsonb_typeof(p_compensacion) = 'object' THEN
    BEGIN
      v_comp_monto := ROUND(COALESCE((p_compensacion->>'monto')::numeric, 0), 2);
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'El monto a compensar no es un número';
    END;
    IF v_comp_monto < 0 THEN
      RAISE EXCEPTION 'El monto a compensar no puede ser negativo';
    END IF;
  END IF;

  v_hay_pago := COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(p_medios) = 'array' THEN p_medios END), 0) > 0
                OR COALESCE(cardinality(p_nota_credito_ids), 0) > 0
                OR ROUND(COALESCE(p_ajuste_redondeo, 0), 2) <> 0;

  IF v_comp_monto > 0 THEN
    IF p_origen IS DISTINCT FROM 'general' THEN
      RAISE EXCEPTION 'La compensación se registra solo desde Gestión';
    END IF;
    SELECT cliente_id INTO v_cliente_id FROM proveedores WHERE id = p_proveedor_id;
    IF v_cliente_id IS NULL THEN
      RAISE EXCEPTION 'Este proveedor no está vinculado a ningún cliente: no hay nada que compensar';
    END IF;
    SELECT array_agg((x)::uuid) INTO v_venta_ids
    FROM jsonb_array_elements_text(COALESCE(p_compensacion->'venta_ids', '[]'::jsonb)) AS x;
    v_comp_id := fn_compensar(v_cliente_id, p_proveedor_id, v_comp_monto, v_venta_ids, p_factura_ids, p_fecha, p_nota);
  END IF;

  -- Sin compensación, v3 tal cual (sus errores de "ingresá un monto" incluidos).
  IF v_hay_pago OR v_comp_monto = 0 THEN
    v_pago := registrar_pago_proveedor_v3(p_proveedor_id, p_medios, p_factura_ids, p_nota_credito_ids, p_origen,
                                          p_cierre_caja_id, p_fecha, p_nota, p_monto, p_ajuste_redondeo);
  END IF;

  RETURN jsonb_build_object('compensacion_id', v_comp_id, 'compensado', v_comp_monto, 'pago', v_pago);
END;
$$;
REVOKE ALL ON FUNCTION registrar_pago_proveedor_v4(UUID, JSONB, UUID[], UUID[], origen_egreso, UUID, DATE, TEXT, NUMERIC, NUMERIC, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION registrar_pago_proveedor_v4(UUID, JSONB, UUID[], UUID[], origen_egreso, UUID, DATE, TEXT, NUMERIC, NUMERIC, JSONB) TO authenticated, service_role;


-- ── A9. Cobro con compensación ──────────────────────────────────────────────────────────
-- p_compensacion = {"monto": n, "factura_ids": [...]} (factura_ids opcional: los más viejos).
-- Primero compensa contra las ventas elegidas (p_venta_ids) y después cobra el resto (v1).
CREATE OR REPLACE FUNCTION registrar_cobro_cliente_v2(
  p_cliente_id       UUID,
  p_medios           JSONB,
  p_venta_ids        UUID[] DEFAULT NULL,
  p_origen           origen_egreso DEFAULT 'turno',
  p_fecha            DATE DEFAULT NULL,
  p_nota             TEXT DEFAULT NULL,
  p_monto            NUMERIC DEFAULT NULL,
  p_ajuste_redondeo  NUMERIC DEFAULT 0,
  p_compensacion     JSONB DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_comp_monto NUMERIC := 0;
  v_comp_id UUID;
  v_proveedor_id UUID;
  v_factura_ids UUID[];
  v_cobro JSONB;
  v_hay_cobro BOOLEAN;
BEGIN
  IF p_compensacion IS NOT NULL AND jsonb_typeof(p_compensacion) = 'object' THEN
    BEGIN
      v_comp_monto := ROUND(COALESCE((p_compensacion->>'monto')::numeric, 0), 2);
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'El monto a compensar no es un número';
    END;
    IF v_comp_monto < 0 THEN
      RAISE EXCEPTION 'El monto a compensar no puede ser negativo';
    END IF;
  END IF;

  v_hay_cobro := COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(p_medios) = 'array' THEN p_medios END), 0) > 0
                 OR ROUND(COALESCE(p_ajuste_redondeo, 0), 2) <> 0;

  IF v_comp_monto > 0 THEN
    IF p_origen IS DISTINCT FROM 'general' THEN
      RAISE EXCEPTION 'La compensación se registra solo desde Gestión';
    END IF;
    SELECT id INTO v_proveedor_id FROM proveedores WHERE cliente_id = p_cliente_id;
    IF v_proveedor_id IS NULL THEN
      RAISE EXCEPTION 'Este cliente no está vinculado a ningún proveedor: no hay nada que compensar';
    END IF;
    SELECT array_agg((x)::uuid) INTO v_factura_ids
    FROM jsonb_array_elements_text(COALESCE(p_compensacion->'factura_ids', '[]'::jsonb)) AS x;
    v_comp_id := fn_compensar(p_cliente_id, v_proveedor_id, v_comp_monto, p_venta_ids, v_factura_ids, p_fecha, p_nota);
  END IF;

  IF v_hay_cobro OR v_comp_monto = 0 THEN
    v_cobro := registrar_cobro_cliente(p_cliente_id, p_medios, p_venta_ids, p_origen, p_fecha, p_nota, p_monto, p_ajuste_redondeo);
  END IF;

  RETURN jsonb_build_object('compensacion_id', v_comp_id, 'compensado', v_comp_monto, 'cobro', v_cobro);
END;
$$;
REVOKE ALL ON FUNCTION registrar_cobro_cliente_v2(UUID, JSONB, UUID[], origen_egreso, DATE, TEXT, NUMERIC, NUMERIC, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION registrar_cobro_cliente_v2(UUID, JSONB, UUID[], origen_egreso, DATE, TEXT, NUMERIC, NUMERIC, JSONB) TO authenticated, service_role;


-- ── A10. Liquidar sueldo: comprobante X + compensación + pago ────────────────────────────
-- p_periodo: cualquier día del mes que se liquida. p_concepto: 'Sueldo', 'Aguinaldo', etc.
-- Un mismo concepto y mes no se liquida dos veces (salvo que el anterior esté anulado).
-- compensado + medios ≤ monto; lo que falta queda pendiente en la cuenta del proveedor.
CREATE OR REPLACE FUNCTION liquidar_sueldo(
  p_proveedor_id  UUID,
  p_periodo       DATE,
  p_monto         NUMERIC,
  p_medios        JSONB DEFAULT '[]'::jsonb,
  p_compensacion  JSONB DEFAULT NULL,
  p_fecha         DATE DEFAULT NULL,
  p_concepto      TEXT DEFAULT 'Sueldo',
  p_nota          TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_hoy DATE := (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date;
  v_fecha DATE := COALESCE(p_fecha, v_hoy);
  v_monto NUMERIC := ROUND(COALESCE(p_monto, 0), 2);
  v_concepto TEXT := COALESCE(NULLIF(btrim(p_concepto), ''), 'Sueldo');
  v_numero TEXT;
  v_comp NUMERIC := 0;
  v_medios NUMERIC := 0;
  v_elem JSONB;
  v_factura_id UUID;
  v_res JSONB;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM perfiles WHERE id = auth.uid() AND rol = 'admin' AND activo = true) THEN
    RAISE EXCEPTION 'Solo un administrador puede liquidar sueldos';
  END IF;
  IF p_periodo IS NULL THEN RAISE EXCEPTION 'Falta el mes que se liquida'; END IF;
  IF v_monto <= 0 THEN RAISE EXCEPTION 'El sueldo tiene que ser mayor a cero'; END IF;
  IF v_fecha > v_hoy THEN RAISE EXCEPTION 'La fecha no puede ser futura'; END IF;

  PERFORM 1 FROM proveedores WHERE id = p_proveedor_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Proveedor no encontrado'; END IF;
  IF NOT es_proveedor_interno(p_proveedor_id) THEN
    RAISE EXCEPTION 'Solo se liquida sueldo a un proveedor vinculado a una dueña o empleada (cliente interno)';
  END IF;

  -- Comprobante X: "Sueldo 11/2026". Sin tildes (el trigger sin_acentos las saca igual).
  v_numero := v_concepto || ' ' || to_char(p_periodo, 'MM/YYYY');
  IF EXISTS (SELECT 1 FROM facturas_compra
             WHERE proveedor_id = p_proveedor_id AND NOT anulada AND letra = 'X'
               AND lower(btrim(numero_comprobante)) = lower(v_numero)) THEN
    RAISE EXCEPTION 'Ya hay una liquidación "%" para este proveedor (anulala si hay que rehacerla)', v_numero;
  END IF;

  IF p_compensacion IS NOT NULL AND jsonb_typeof(p_compensacion) = 'object' THEN
    v_comp := ROUND(COALESCE((p_compensacion->>'monto')::numeric, 0), 2);
  END IF;
  FOR v_elem IN SELECT e FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_medios) = 'array' THEN p_medios ELSE '[]'::jsonb END) AS e LOOP
    v_medios := v_medios + ROUND(COALESCE((v_elem->>'monto')::numeric, 0), 2);
  END LOOP;
  IF v_comp + v_medios > v_monto THEN
    RAISE EXCEPTION 'Lo compensado (%) más lo pagado (%) supera el sueldo (%)',
      formato_pesos(v_comp), formato_pesos(v_medios), formato_pesos(v_monto);
  END IF;

  v_factura_id := cargar_factura_compra(
    p_proveedor_id, 'factura', 'X', NULL, v_numero, v_fecha, NULL, 'cuenta_corriente',
    jsonb_build_array(jsonb_build_object(
      'descripcion', v_numero, 'cantidad', 1, 'precio_unitario_sin_iva', v_monto, 'descuento_porcentaje', 0)),
    NULL, 0, 'servicios');

  IF v_comp > 0 OR v_medios > 0 THEN
    v_res := registrar_pago_proveedor_v4(p_proveedor_id, p_medios, ARRAY[v_factura_id], NULL, 'general', NULL,
                                         v_fecha, COALESCE(NULLIF(btrim(p_nota), ''), v_numero), NULL, 0, p_compensacion);
  END IF;

  RETURN jsonb_build_object('factura_id', v_factura_id, 'numero', v_numero, 'monto', v_monto,
                            'compensado', v_comp, 'pagado', v_medios,
                            'pendiente', v_monto - v_comp - v_medios, 'detalle', v_res);
END;
$$;
REVOKE ALL ON FUNCTION liquidar_sueldo(UUID, DATE, NUMERIC, JSONB, JSONB, DATE, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION liquidar_sueldo(UUID, DATE, NUMERIC, JSONB, JSONB, DATE, TEXT, TEXT) TO authenticated, service_role;


-- ── A11. Vincular / desvincular ─────────────────────────────────────────────────────────
-- p_proveedor_id NULL = crea el proveedor con los datos del cliente (caso dueñas / empleadas).
-- Con un proveedor existente (caso KOGAN), lo vincula si no está vinculado a otro cliente.
CREATE OR REPLACE FUNCTION vincular_proveedor_cliente(p_cliente_id UUID, p_proveedor_id UUID DEFAULT NULL)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_cli clientes%ROWTYPE;
  v_prov_id UUID := p_proveedor_id;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM perfiles WHERE id = auth.uid() AND rol = 'admin' AND activo = true) THEN
    RAISE EXCEPTION 'Solo un administrador puede vincular un cliente con un proveedor';
  END IF;
  SELECT * INTO v_cli FROM clientes WHERE id = p_cliente_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Cliente no encontrado'; END IF;
  IF NOT v_cli.activo THEN RAISE EXCEPTION 'El cliente está inactivo'; END IF;

  IF EXISTS (SELECT 1 FROM proveedores WHERE cliente_id = p_cliente_id) THEN
    RAISE EXCEPTION 'Este cliente ya está vinculado a un proveedor';
  END IF;

  IF v_prov_id IS NULL THEN
    INSERT INTO proveedores (razon_social, cuit, direccion, telefono, mail, observaciones)
    VALUES (COALESCE(NULLIF(btrim(v_cli.razon_social), ''), v_cli.nombre_fantasia),
            v_cli.cuit, v_cli.domicilio, v_cli.celular, v_cli.mail,
            CASE WHEN v_cli.tipo = 'interno' THEN 'Cuenta de sueldo (cliente interno)' ELSE 'Creado desde el cliente' END)
    RETURNING id INTO v_prov_id;
  ELSE
    PERFORM 1 FROM proveedores WHERE id = v_prov_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Proveedor no encontrado'; END IF;
    IF EXISTS (SELECT 1 FROM proveedores WHERE id = v_prov_id AND cliente_id IS NOT NULL) THEN
      RAISE EXCEPTION 'Ese proveedor ya está vinculado a otro cliente';
    END IF;
  END IF;

  PERFORM set_config('virikyna.vinculo_cliente', 'on', true);
  UPDATE proveedores SET cliente_id = p_cliente_id WHERE id = v_prov_id;
  PERFORM set_config('virikyna.vinculo_cliente', '', true);

  RETURN v_prov_id;
END;
$$;
REVOKE ALL ON FUNCTION vincular_proveedor_cliente(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION vincular_proveedor_cliente(UUID, UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION desvincular_proveedor_cliente(p_proveedor_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM perfiles WHERE id = auth.uid() AND rol = 'admin' AND activo = true) THEN
    RAISE EXCEPTION 'Solo un administrador puede desvincular un proveedor';
  END IF;
  PERFORM 1 FROM proveedores WHERE id = p_proveedor_id AND cliente_id IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'El proveedor no está vinculado a ningún cliente'; END IF;
  IF EXISTS (SELECT 1 FROM compensaciones WHERE proveedor_id = p_proveedor_id AND revertida_at IS NULL) THEN
    RAISE EXCEPTION 'Tiene compensaciones vigentes: revertilas antes de desvincular';
  END IF;
  PERFORM set_config('virikyna.vinculo_cliente', 'on', true);
  UPDATE proveedores SET cliente_id = NULL WHERE id = p_proveedor_id;
  PERFORM set_config('virikyna.vinculo_cliente', '', true);
END;
$$;
REVOKE ALL ON FUNCTION desvincular_proveedor_cliente(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION desvincular_proveedor_cliente(UUID) TO authenticated, service_role;


-- ── A12. revertir_movimiento: sueldo + compensaciones ───────────────────────────────────
-- Cambios sobre docs/71: (1) un pago o cobro que es parte de una compensación no se revierte
-- suelto (va por revertir_compensacion); (2) la reversión de un pago copia la categoría del
-- egreso (sueldo o pago a proveedor) y el tipo del movimiento de cuenta (sueldo o pago_proveedor).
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
    INSERT INTO egresos (cierre_caja_id, origen, categoria, monto, descripcion, forma_pago, usuario_id, revierte_egreso_id)
    VALUES (NULLIF(v_row->>'cierre_caja_id','')::UUID, (v_row->>'origen')::origen_egreso, (v_row->>'categoria')::categoria_egreso,
            -1 * (v_row->>'monto')::NUMERIC, 'Reversión: ' || COALESCE(v_row->>'descripcion', ''),
            (v_row->>'forma_pago')::forma_pago_egreso, auth.uid(), (v_row->>'id')::UUID)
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
      INSERT INTO pagos_proveedor_medios (pago_proveedor_id, medio, monto, numero, banco, fecha_salida, fecha_pago, propio, orden, revierte_medio_id)
      VALUES (v_pago_rev_id, v_medio.medio, -1 * v_medio.monto, v_medio.numero, v_medio.banco, v_medio.fecha_salida,
              v_medio.fecha_pago, v_medio.propio, v_medio.orden, v_medio.id)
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
                             pago_proveedor_id, pago_proveedor_medio_id)
        VALUES (v_egreso.origen, v_egreso.categoria, -1 * v_egreso.monto,
                CASE WHEN v_egreso.categoria = 'sueldo' THEN 'Reversión de sueldo' ELSE 'Reversión de pago a proveedor' END,
                v_egreso.forma_pago, auth.uid(), v_egreso.id, v_pago_rev_id,
                (v_mapa_medios->>(v_egreso.pago_proveedor_medio_id::text))::UUID);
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
      INSERT INTO pagos_cliente_medios (pago_cliente_id, forma_pago, monto, orden, revierte_medio_id)
      VALUES (v_pago_rev_id, v_medio_cli.forma_pago, -1 * v_medio_cli.monto, v_medio_cli.orden, v_medio_cli.id);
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

COMMIT;
