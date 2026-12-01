-- =====================================================================================
-- docs/77 — Transferencias desde Caja Gestión: elegir la cuenta (Mercado Pago o Galicia)
-- =====================================================================================
-- Pedido (2026-12-01): en todo movimiento de plata desde Caja Gestión con medio "Transferencia"
-- Alicia elige si sale (o entra) por Mercado Pago o por Galicia, y la card de esa cuenta es la que
-- se mueve. Hasta ahora la transferencia iba fija a la cuenta de cuenta_forma_pago (Mercado Pago).
--
-- Alcance (todo lo que mueve plata de Caja Gestión con transferencia):
--   · registrar_pago_proveedor_v3  → pagos a proveedor (y v4 con compensación, y liquidar_sueldo,
--                                    que delegan en v3): cada medio de p_medios acepta "cuenta_id".
--   · registrar_cobro_cliente      → cobros a clientes (y v2): ídem, solo con origen 'general'.
--   · registrar_egreso_general     → egresos generales: nuevo parámetro p_cuenta_id.
--   · revertir_movimiento          → las reversiones copian la cuenta (los saldos ya se espejaban).
-- Movimientos manuales y transferencias entre cuentas ya eligen la cuenta: sin cambios.
--
-- Compatibilidad: sin cuenta (Virikyna Local, apps sin actualizar) todo sigue como antes: la
-- transferencia va a la cuenta de cuenta_forma_pago. La cuenta queda guardada en el medio / egreso
-- (columna cuenta_id) para mostrarla en los listados. Los registros viejos quedan con cuenta NULL.
--
-- Orden: PARTE A (transacción) → push de Gestión. Re-corrible.
-- Pruebas: docs/77b (en la restauración local).
-- =====================================================================================

-- ============================== PARTE A ==============================
BEGIN;

-- ── A1. Columnas ──
ALTER TABLE egresos ADD COLUMN IF NOT EXISTS cuenta_id UUID REFERENCES cuentas(id);
ALTER TABLE pagos_proveedor_medios ADD COLUMN IF NOT EXISTS cuenta_id UUID REFERENCES cuentas(id);
ALTER TABLE pagos_cliente_medios ADD COLUMN IF NOT EXISTS cuenta_id UUID REFERENCES cuentas(id);

ALTER TABLE egresos DROP CONSTRAINT IF EXISTS egresos_cuenta_solo_transferencia;
ALTER TABLE egresos ADD CONSTRAINT egresos_cuenta_solo_transferencia
  CHECK (cuenta_id IS NULL OR forma_pago = 'transferencia');
ALTER TABLE pagos_proveedor_medios DROP CONSTRAINT IF EXISTS pagos_proveedor_medios_cuenta_solo_transferencia;
ALTER TABLE pagos_proveedor_medios ADD CONSTRAINT pagos_proveedor_medios_cuenta_solo_transferencia
  CHECK (cuenta_id IS NULL OR medio = 'transferencia');
ALTER TABLE pagos_cliente_medios DROP CONSTRAINT IF EXISTS pagos_cliente_medios_cuenta_solo_transferencia;
ALTER TABLE pagos_cliente_medios ADD CONSTRAINT pagos_cliente_medios_cuenta_solo_transferencia
  CHECK (cuenta_id IS NULL OR forma_pago = 'transferencia');

COMMENT ON COLUMN egresos.cuenta_id IS 'docs/77: cuenta de la que salió la transferencia (NULL: otro medio o anterior a docs/77)';
COMMENT ON COLUMN pagos_proveedor_medios.cuenta_id IS 'docs/77: cuenta de la que salió la transferencia';
COMMENT ON COLUMN pagos_cliente_medios.cuenta_id IS 'docs/77: cuenta a la que entró la transferencia (solo cobros de Gestión)';

-- ── A2. Cuenta de una transferencia: la elegida (validada) o la de siempre ──
CREATE OR REPLACE FUNCTION public.cuenta_de_transferencia(p_cuenta_id UUID)
 RETURNS UUID
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v UUID;
BEGIN
  IF p_cuenta_id IS NULL THEN
    SELECT cuenta_id INTO v FROM cuenta_forma_pago WHERE forma_pago = 'transferencia';
    RETURN v;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM cuentas WHERE id = p_cuenta_id) THEN
    RAISE EXCEPTION 'La cuenta elegida para la transferencia no existe (recargá la pantalla)';
  END IF;
  IF EXISTS (SELECT 1 FROM cuenta_forma_pago WHERE forma_pago = 'efectivo' AND cuenta_id = p_cuenta_id) THEN
    RAISE EXCEPTION 'Una transferencia no va por la cuenta Efectivo: elegí Mercado Pago o Galicia';
  END IF;
  RETURN p_cuenta_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.cuenta_de_transferencia(UUID) FROM PUBLIC, anon, authenticated;

-- ── A3. registrar_pago_proveedor_v3: cuenta de cada transferencia (también v4 y liquidar_sueldo, que delegan acá) ──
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
  v_m_cuenta UUID[] := '{}'; -- docs/77: cuenta de cada transferencia
  v_cta UUID;               -- docs/77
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
    -- docs/77: la transferencia sale de la cuenta elegida (Mercado Pago o Galicia). Sin cuenta
    -- (Local, apps viejas) sale de la de siempre (cuenta_forma_pago).
    v_cta := NULL;
    IF NULLIF(v_elem->>'cuenta_id', '') IS NOT NULL THEN
      IF v_medio <> 'transferencia' THEN
        RAISE EXCEPTION 'Solo una transferencia lleva cuenta (medio %)', v_cant;
      END IF;
      v_cta := cuenta_de_transferencia((v_elem->>'cuenta_id')::uuid);
    ELSIF v_medio = 'transferencia' THEN
      v_cta := cuenta_de_transferencia(NULL);
    END IF;
    v_m_cuenta := array_append(v_m_cuenta, v_cta);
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
    INSERT INTO pagos_proveedor_medios (pago_proveedor_id, medio, monto, numero, banco, fecha_salida, fecha_pago, orden, cuenta_id)
    VALUES (v_pago_id, v_m_medio[i], v_m_monto[i], v_m_numero[i], v_m_banco[i], v_m_salida[i], v_m_pago[i], i, v_m_cuenta[i])
    RETURNING id INTO v_medio_id;
    v_m_ids := array_append(v_m_ids, v_medio_id);

    -- Con varios medios, el egreso dice cuál es (Egresos y el cierre lo listan por renglón).
    -- docs/76: a una dueña / empleada, "Sueldo — <nombre>".
    v_desc := CASE WHEN v_interno THEN 'Sueldo — ' || v_nombre ELSE 'Pago a proveedor' END
      || COALESCE(' — ' || v_nota, '') ||
      CASE WHEN v_cant > 1 THEN ' (' ||
        CASE v_m_medio[i] WHEN 'efectivo' THEN 'efectivo' WHEN 'transferencia' THEN 'transferencia' || COALESCE(' ' || (SELECT c.nombre FROM cuentas c WHERE c.id = v_m_cuenta[i]), '')
          WHEN 'cheque' THEN 'cheque N° ' || v_m_numero[i] ELSE 'echeq N° ' || v_m_numero[i] END || ')'
      ELSE '' END;

    INSERT INTO egresos (cierre_caja_id, origen, categoria, monto, descripcion, forma_pago, usuario_id, fecha,
                         pago_proveedor_id, pago_proveedor_medio_id, cuenta_id)
    VALUES (p_cierre_caja_id, p_origen,
            CASE WHEN v_interno THEN 'sueldo'::categoria_egreso ELSE 'pago_proveedor'::categoria_egreso END,
            v_m_monto[i], v_desc,
            v_m_medio[i], auth.uid(), v_fecha, v_pago_id, v_medio_id, v_m_cuenta[i]);

    -- Cheque y echeq no impactan cuentas (no son plata líquida al registrarse — docs/15).
    -- docs/58: el efectivo de Local (origen 'turno') sale del cajón y queda en el Cierre Z; la cuenta
    -- Efectivo (Caja Gestión) solo baja con lo que paga Gestión. La transferencia sale del banco igual.
    IF v_m_medio[i] = 'transferencia' OR (v_m_medio[i] = 'efectivo' AND p_origen = 'general') THEN
      INSERT INTO movimientos_cuenta (cuenta_id, tipo, monto, descripcion, referencia_id, usuario_id)
      SELECT COALESCE(v_m_cuenta[i], cuenta_id),  -- docs/77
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

-- ── A4. registrar_cobro_cliente: cuenta de cada transferencia desde Gestión (también v2) ──
CREATE OR REPLACE FUNCTION public.registrar_cobro_cliente(p_cliente_id uuid, p_medios jsonb, p_venta_ids uuid[] DEFAULT NULL::uuid[], p_origen origen_egreso DEFAULT 'turno'::origen_egreso, p_fecha date DEFAULT NULL::date, p_nota text DEFAULT NULL::text, p_monto numeric DEFAULT NULL::numeric, p_ajuste_redondeo numeric DEFAULT 0)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_hoy DATE := (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date;
  v_fecha DATE;
  v_nota TEXT := NULLIF(btrim(p_nota), '');
  v_ajuste NUMERIC := ROUND(COALESCE(p_ajuste_redondeo, 0), 2);  -- docs/71
  v_elem jsonb;
  v_txt text;
  v_val NUMERIC;
  v_m_forma forma_pago_venta[] := '{}';
  v_m_monto NUMERIC[] := '{}';
  v_cant INT := 0;
  v_monto NUMERIC := 0;
  v_venta_ids UUID[];
  v_mal RECORD;
  v_cobrable NUMERIC;
  v_doc_ids UUID[] := '{}';
  v_doc_saldos NUMERIC[] := '{}';
  v_plan_doc UUID[] := '{}';
  v_plan_monto NUMERIC[] := '{}';
  v_rest NUMERIC;
  v_aplicar NUMERIC;
  v_pago_id UUID;
  v_sin_medios BOOLEAN;
  v_m_cuenta UUID[] := '{}';  -- docs/77
  v_cta UUID;                -- docs/77
  i INT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM perfiles WHERE id = auth.uid() AND activo = true) THEN
    RAISE EXCEPTION 'Usuario no autorizado';
  END IF;
  IF p_origen IS NULL THEN
    RAISE EXCEPTION 'Falta el origen del cobro';
  END IF;
  IF p_origen = 'general' AND NOT EXISTS (
    SELECT 1 FROM perfiles WHERE id = auth.uid() AND rol = 'admin' AND activo = true
  ) THEN
    RAISE EXCEPTION 'Solo un administrador puede registrar un cobro desde Gestión';
  END IF;

  -- docs/71: un ajuste positivo solo (sin medios) es válido; no entra a la caja.
  IF p_medios IS NOT NULL AND jsonb_typeof(p_medios) <> 'array' THEN
    RAISE EXCEPTION 'Los medios de cobro tienen que venir como lista';
  END IF;
  v_sin_medios := p_medios IS NULL OR jsonb_array_length(p_medios) = 0;
  IF v_sin_medios AND v_ajuste <= 0 THEN
    RAISE EXCEPTION 'Agregá al menos un medio de cobro';
  END IF;

  IF p_origen = 'turno' THEN
    -- El cobro de Local entra al Cierre del día: tiene que haber caja abierta y es de hoy.
    -- docs/71: un ajuste solo no entra al Cierre (no tiene medios): no exige caja abierta.
    IF NOT v_sin_medios AND NOT EXISTS (SELECT 1 FROM aperturas_caja WHERE cierre_z_id IS NULL) THEN
      RAISE EXCEPTION 'Abrí la caja para registrar un cobro';
    END IF;
    IF p_fecha IS NOT NULL AND p_fecha <> v_hoy THEN
      RAISE EXCEPTION 'Un cobro en la caja de Local es siempre de hoy';
    END IF;
    v_fecha := v_hoy;
  ELSE
    v_fecha := COALESCE(p_fecha, v_hoy);
    IF v_fecha > v_hoy THEN
      RAISE EXCEPTION 'La fecha del cobro no puede ser futura';
    END IF;
  END IF;

  -- ── Medios ──
  FOR v_elem IN SELECT e FROM jsonb_array_elements(COALESCE(p_medios, '[]'::jsonb)) AS e LOOP
    v_cant := v_cant + 1;
    v_txt := v_elem->>'forma_pago';
    IF v_txt IS NULL OR v_txt NOT IN ('efectivo', 'transferencia', 'qr', 'tarjeta_debito', 'tarjeta_credito') THEN
      RAISE EXCEPTION 'Medio de cobro % no válido (efectivo, transferencia, QR, débito o crédito)', COALESCE(v_txt, 'vacío');
    END IF;
    BEGIN
      v_val := round((v_elem->>'monto')::numeric, 2);
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'El monto del medio % no es un número', v_cant;
    END;
    IF v_val IS NULL OR v_val <= 0 THEN
      RAISE EXCEPTION 'Cada medio tiene que tener un monto mayor a cero (medio %)', v_cant;
    END IF;
    -- docs/77: desde Gestión la transferencia entra a la cuenta elegida (Mercado Pago o Galicia).
    -- En Local entra al Cierre Z y de ahí a la cuenta de siempre: no se elige.
    v_cta := NULL;
    IF NULLIF(v_elem->>'cuenta_id', '') IS NOT NULL THEN
      IF v_txt <> 'transferencia' THEN
        RAISE EXCEPTION 'Solo una transferencia lleva cuenta (medio %)', v_cant;
      END IF;
      IF p_origen <> 'general' THEN
        RAISE EXCEPTION 'La cuenta de la transferencia se elige solo en un cobro desde Gestión';
      END IF;
      v_cta := cuenta_de_transferencia((v_elem->>'cuenta_id')::uuid);
    ELSIF v_txt = 'transferencia' AND p_origen = 'general' THEN
      v_cta := cuenta_de_transferencia(NULL);
    END IF;
    v_m_cuenta := array_append(v_m_cuenta, v_cta);
    v_m_forma := array_append(v_m_forma, v_txt::forma_pago_venta);
    v_m_monto := array_append(v_m_monto, v_val);
    v_monto := v_monto + v_val;
  END LOOP;
  IF p_monto IS NOT NULL AND round(p_monto, 2) <> v_monto THEN
    RAISE EXCEPTION 'La suma de los medios (%) no coincide con el total del cobro (%)', v_monto, round(p_monto, 2);
  END IF;
  IF v_ajuste < 0 AND v_monto + v_ajuste <= 0 THEN
    RAISE EXCEPTION 'El ajuste por redondeo (%) no puede ser mayor que lo que se cobra (%)',
      formato_pesos(v_ajuste), formato_pesos(v_monto);
  END IF;

  SELECT array_agg(DISTINCT x) INTO v_venta_ids FROM unnest(p_venta_ids) AS x WHERE x IS NOT NULL;

  -- Serializa los cobros de un mismo cliente (dos cajas cobrando la misma venta a la vez).
  PERFORM 1 FROM clientes WHERE id = p_cliente_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cliente no encontrado';
  END IF;

  -- ── Ventas elegidas ──
  IF v_venta_ids IS NOT NULL THEN
    IF (SELECT count(*) FROM ventas WHERE id = ANY(v_venta_ids)) <> cardinality(v_venta_ids) THEN
      RAISE EXCEPTION 'Alguna de las ventas elegidas no existe';
    END IF;
    SELECT numero INTO v_mal FROM ventas WHERE id = ANY(v_venta_ids) AND cliente_id IS DISTINCT FROM p_cliente_id LIMIT 1;
    IF FOUND THEN RAISE EXCEPTION 'La venta N° % no es de este cliente', v_mal.numero; END IF;
    SELECT numero INTO v_mal FROM ventas WHERE id = ANY(v_venta_ids) AND forma_pago <> 'cuenta_corriente' LIMIT 1;
    IF FOUND THEN RAISE EXCEPTION 'La venta N° % no es a cuenta corriente', v_mal.numero; END IF;
    SELECT numero INTO v_mal FROM ventas WHERE id = ANY(v_venta_ids) AND estado = 'anulada' LIMIT 1;
    IF FOUND THEN RAISE EXCEPTION 'La venta N° % está anulada', v_mal.numero; END IF;
    SELECT numero INTO v_mal FROM ventas WHERE id = ANY(v_venta_ids) AND estado_interno IS NOT NULL LIMIT 1;
    IF FOUND THEN RAISE EXCEPTION 'La venta N° % es de consumo interno: no se cobra, se finaliza', v_mal.numero; END IF;
    SELECT numero INTO v_mal FROM ventas_cuenta_corriente_saldo WHERE id = ANY(v_venta_ids) AND saldo_pendiente <= 0 LIMIT 1;
    IF FOUND THEN RAISE EXCEPTION 'La venta N° % ya está saldada', v_mal.numero; END IF;
  END IF;

  -- No se cobra más de lo que el cliente debe (sin contar consumo interno pendiente).
  -- docs/71: lo que cancela el cobro es plata + ajuste.
  SELECT saldo_cobrable INTO v_cobrable FROM clientes_saldo WHERE id = p_cliente_id;
  IF COALESCE(v_cobrable, 0) <= 0 THEN
    RAISE EXCEPTION 'Este cliente no tiene saldo a cobrar';
  END IF;
  IF v_monto + v_ajuste > v_cobrable THEN
    RAISE EXCEPTION 'El cobro (%) supera lo que debe el cliente (%)', v_monto + v_ajuste, v_cobrable;
  END IF;

  -- ── Ventas a cancelar: las elegidas, o todas las pendientes; más viejas primero ──
  SELECT COALESCE(array_agg(s.id ORDER BY s.created_at, s.id), '{}'),
         COALESCE(array_agg(s.saldo_pendiente ORDER BY s.created_at, s.id), '{}')
  INTO v_doc_ids, v_doc_saldos
  FROM ventas_cuenta_corriente_saldo s
  WHERE s.cliente_id = p_cliente_id
    AND s.estado <> 'anulada' AND s.estado_interno IS NULL
    AND s.saldo_pendiente > 0
    AND (v_venta_ids IS NULL OR s.id = ANY(v_venta_ids));

  v_rest := v_monto + v_ajuste;
  i := 1;
  WHILE i <= cardinality(v_doc_ids) AND v_rest > 0 LOOP
    v_aplicar := LEAST(v_doc_saldos[i], v_rest);
    v_plan_doc := array_append(v_plan_doc, v_doc_ids[i]);
    v_plan_monto := array_append(v_plan_monto, v_aplicar);
    v_rest := v_rest - v_aplicar;
    i := i + 1;
  END LOOP;

  -- docs/71: un ajuste positivo da por cobrados centavos que faltaron; si sobra, crearía saldo a
  -- favor sin plata que lo respalde.
  IF v_ajuste > 0 AND v_rest > 0 THEN
    RAISE EXCEPTION 'El ajuste por redondeo tiene que quedar aplicado a ventas: con este cobro sobran % (no hay tanto saldo pendiente en ventas)',
      formato_pesos(v_rest);
  END IF;

  -- ── Escritura ──
  INSERT INTO pagos_cliente (cliente_id, venta_id, monto, forma_pago, usuario_id, origen, fecha, nota, ajuste_redondeo)
  VALUES (p_cliente_id,
          CASE WHEN cardinality(v_plan_doc) = 1 AND v_rest = 0 THEN v_plan_doc[1] END,  -- deprecated
          v_monto,
          CASE WHEN v_cant = 0 THEN NULL  -- docs/71: ajuste solo
               WHEN v_cant = 1 THEN v_m_forma[1] ELSE 'combinado'::forma_pago_venta END,
          auth.uid(), p_origen, v_fecha, v_nota, v_ajuste)
  RETURNING id INTO v_pago_id;

  INSERT INTO pagos_cliente_aplicaciones (pago_cliente_id, venta_id, monto, operacion_id, usuario_id)
  SELECT v_pago_id, t.doc, t.monto, v_pago_id, auth.uid()
  FROM unnest(v_plan_doc, v_plan_monto) AS t(doc, monto);

  FOR i IN 1 .. v_cant LOOP
    INSERT INTO pagos_cliente_medios (pago_cliente_id, forma_pago, monto, orden, cuenta_id)
    VALUES (v_pago_id, v_m_forma[i], v_m_monto[i], i, v_m_cuenta[i]);
    -- docs/58 + D13: lo cobrado en la caja de Local no toca cuentas acá (efectivo queda en el cajón;
    -- el resto entra a su cuenta al validar el Z, como las ventas). Gestión: directo a la cuenta.
    IF p_origen = 'general' THEN
      INSERT INTO movimientos_cuenta (cuenta_id, tipo, monto, referencia_id, usuario_id)
      SELECT COALESCE(v_m_cuenta[i], cuenta_id), 'pago_cliente', v_m_monto[i], v_pago_id, auth.uid()  -- docs/77
      FROM cuenta_forma_pago WHERE forma_pago = v_m_forma[i];
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'pago_id', v_pago_id,
    'monto', v_monto,
    'ajuste_redondeo', v_ajuste,  -- docs/71
    'aplicado', v_monto + v_ajuste - v_rest,
    'a_cuenta', v_rest,
    'aplicaciones', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', a.id, 'venta_id', a.venta_id, 'monto', a.monto)
                       ORDER BY array_position(v_plan_doc, a.venta_id))
      FROM pagos_cliente_aplicaciones a WHERE a.operacion_id = v_pago_id
    ), '[]'::jsonb)
  );
END;
$function$;

-- ── A5. registrar_egreso_general: p_cuenta_id (reemplaza la versión de 7 parámetros) ──
DROP FUNCTION IF EXISTS public.registrar_egreso_general(categoria_egreso, numeric, text, forma_pago_egreso, origen_egreso, uuid, date);
CREATE OR REPLACE FUNCTION public.registrar_egreso_general(p_categoria categoria_egreso, p_monto numeric, p_descripcion text, p_forma_pago forma_pago_egreso, p_origen origen_egreso DEFAULT 'general'::origen_egreso, p_cierre_caja_id uuid DEFAULT NULL::uuid, p_fecha date DEFAULT CURRENT_DATE, p_cuenta_id uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_egreso_id UUID;
  v_cuenta UUID;  -- docs/77
BEGIN
  IF NOT EXISTS (SELECT 1 FROM perfiles WHERE id = auth.uid() AND activo = true) THEN
    RAISE EXCEPTION 'Usuario no autorizado';
  END IF;
  IF p_origen = 'general' AND NOT EXISTS (SELECT 1 FROM perfiles WHERE id = auth.uid() AND rol = 'admin' AND activo = true) THEN
    RAISE EXCEPTION 'Solo un administrador puede registrar un egreso de origen general';
  END IF;
  IF p_categoria = 'pago_proveedor' THEN
    RAISE EXCEPTION 'Para pagos a proveedor usá registrar_pago_proveedor, no esta función';
  END IF;
  IF p_descripcion IS NULL OR trim(p_descripcion) = '' THEN
    RAISE EXCEPTION 'La descripción es obligatoria';
  END IF;
  IF p_fecha IS NULL THEN
    RAISE EXCEPTION 'La fecha del egreso es obligatoria';
  END IF;

  -- docs/77: la transferencia sale de la cuenta elegida; sin cuenta, de la de siempre.
  IF p_cuenta_id IS NOT NULL AND p_forma_pago <> 'transferencia' THEN
    RAISE EXCEPTION 'Solo una transferencia lleva cuenta';
  END IF;
  IF p_forma_pago = 'transferencia' THEN
    v_cuenta := cuenta_de_transferencia(p_cuenta_id);
  END IF;

  INSERT INTO egresos (cierre_caja_id, origen, categoria, monto, descripcion, forma_pago, usuario_id, fecha, cuenta_id)
  VALUES (p_cierre_caja_id, p_origen, p_categoria, p_monto, p_descripcion, p_forma_pago, auth.uid(), p_fecha, v_cuenta)
  RETURNING id INTO v_egreso_id;

  -- docs/58: el efectivo de Local (origen 'turno') no sale de la cuenta Efectivo de Caja Gestión.
  IF p_forma_pago = 'transferencia' OR (p_forma_pago = 'efectivo' AND p_origen = 'general') THEN
    INSERT INTO movimientos_cuenta (cuenta_id, tipo, monto, referencia_id, usuario_id)
    SELECT COALESCE(v_cuenta, cuenta_id), 'egreso', -abs(p_monto), v_egreso_id, auth.uid()  -- docs/77
    FROM cuenta_forma_pago WHERE forma_pago = p_forma_pago::text::forma_pago_venta;
  END IF;

  RETURN v_egreso_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.registrar_egreso_general(categoria_egreso, numeric, text, forma_pago_egreso, origen_egreso, uuid, date, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.registrar_egreso_general(categoria_egreso, numeric, text, forma_pago_egreso, origen_egreso, uuid, date, uuid) TO authenticated, service_role;

-- ── A6. revertir_movimiento: las reversiones copian la cuenta (los saldos ya se espejaban por movimientos_cuenta) ──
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

NOTIFY pgrst, 'reload schema';

COMMIT;

-- ============================== PARTE B (verificación, solo lectura) ==============================
-- SELECT p.oid::regprocedure FROM pg_proc p WHERE proname IN ('registrar_egreso_general', 'cuenta_de_transferencia');
--   → registrar_egreso_general de 6 y de 8 parámetros (no la de 7) + cuenta_de_transferencia(uuid)
-- SELECT table_name FROM information_schema.columns WHERE column_name = 'cuenta_id'
--   AND table_name IN ('egresos', 'pagos_proveedor_medios', 'pagos_cliente_medios');  → 3 filas
-- SELECT nombre, saldo_actual FROM cuentas_saldo ORDER BY nombre;  → igual que antes de correrla
