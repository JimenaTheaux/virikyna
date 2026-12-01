// docs/76 — Compensación entre la cuenta corriente de un cliente y la de su proveedor vinculado,
// y liquidación de sueldos (dueñas y empleadas). Todo es solo Gestión y solo administradores: la
// base lo vuelve a validar (fn_compensar, liquidar_sueldo, registrar_pago_proveedor_v4,
// registrar_cobro_cliente_v2, revertir_compensacion, vincular/desvincular_proveedor_cliente).
import type { QueryClient } from '@tanstack/react-query'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { FacturaCompraSaldo, FormaPagoCobro, OrigenEgreso, TipoCliente, VentaCuentaCorrienteSaldo } from '../types/database'
import { ErrorRegistrarPago, etiquetaComprobanteCompra, invalidarCuentaProveedor, proveedorQueryKeys } from './facturasCompra'
import { clienteQueryKeys, etiquetaVenta, invalidarCuentaCliente } from './cuentaCorrienteCliente'
import { payloadMedios, payloadMediosCobro, type MedioPagoForm } from './mediosPago'
import { formatFechaCorta, formatFechaCortaLocal } from './format'

// Un comprobante de "la otra cuenta" que se puede usar para compensar: una venta del cliente (al
// pagarle al proveedor) o un comprobante del proveedor (al cobrarle al cliente).
export type CandidatoCompensacion = {
  id: string
  etiqueta: string
  detalle: string // fecha y, en una venta interna, "consumo interno"
  saldo: number
}

export type VinculoProveedor = {
  proveedorId: string
  clienteId: string
  clienteNombre: string
  clienteTipo: TipoCliente
}

export type VinculoCliente = {
  proveedorId: string
  proveedorNombre: string
}

export const compensacionQueryKeys = {
  todo: ['compensacion'] as const,
  vinculoProveedor: (proveedorId: string) => ['compensacion', 'vinculo-proveedor', proveedorId] as const,
  vinculoCliente: (clienteId: string) => ['compensacion', 'vinculo-cliente', clienteId] as const,
  ventas: (clienteId: string) => ['compensacion', 'ventas', clienteId] as const,
  facturas: (proveedorId: string) => ['compensacion', 'facturas', proveedorId] as const,
  lista: (campo: 'cliente_id' | 'proveedor_id', id: string) => ['compensacion', 'lista', campo, id] as const,
}

const redondear = (n: number) => Math.round(n * 100) / 100
const nombreDe = (c: { razon_social: string | null; nombre_fantasia: string | null }) => c.razon_social || c.nombre_fantasia || 'Cliente'

// Cliente vinculado a un proveedor (null si no tiene).
export function useVinculoProveedor(supabase: SupabaseClient, proveedorId: string | null, habilitado = true) {
  return useQuery({
    queryKey: compensacionQueryKeys.vinculoProveedor(proveedorId ?? ''),
    enabled: habilitado && Boolean(proveedorId),
    queryFn: async (): Promise<VinculoProveedor | null> => {
      const { data, error } = await supabase
        .from('proveedores')
        .select('id, cliente_id, cliente:clientes!proveedores_cliente_id_fkey(id, razon_social, nombre_fantasia, tipo)')
        .eq('id', proveedorId!)
        .maybeSingle()
      if (error) throw error
      const fila = data as unknown as {
        id: string
        cliente_id: string | null
        cliente: { id: string; razon_social: string | null; nombre_fantasia: string | null; tipo: TipoCliente } | null
      } | null
      if (!fila?.cliente_id || !fila.cliente) return null
      return { proveedorId: fila.id, clienteId: fila.cliente.id, clienteNombre: nombreDe(fila.cliente), clienteTipo: fila.cliente.tipo }
    },
  })
}

// Proveedor vinculado a un cliente (null si no tiene).
export function useVinculoCliente(supabase: SupabaseClient, clienteId: string | null, habilitado = true) {
  return useQuery({
    queryKey: compensacionQueryKeys.vinculoCliente(clienteId ?? ''),
    enabled: habilitado && Boolean(clienteId),
    queryFn: async (): Promise<VinculoCliente | null> => {
      const { data, error } = await supabase.from('proveedores').select('id, razon_social').eq('cliente_id', clienteId!).maybeSingle()
      if (error) throw error
      const fila = data as { id: string; razon_social: string } | null
      return fila ? { proveedorId: fila.id, proveedorNombre: fila.razon_social } : null
    },
  })
}

// Ventas del cliente que se pueden compensar: a cta. cte., no anuladas, con saldo, externas o
// internas todavía a revisar (una interna que queda en 0 se finaliza sola). Más viejas primero,
// que es el orden en que las toma la base.
export function useVentasParaCompensar(supabase: SupabaseClient, clienteId: string | null) {
  return useQuery({
    queryKey: compensacionQueryKeys.ventas(clienteId ?? ''),
    enabled: Boolean(clienteId),
    queryFn: async (): Promise<CandidatoCompensacion[]> => {
      const { data, error } = await supabase
        .from('ventas_cuenta_corriente_saldo')
        .select('*')
        .eq('cliente_id', clienteId!)
        .neq('estado', 'anulada')
        .gt('saldo_pendiente', 0)
        .or('estado_interno.is.null,estado_interno.eq.pendiente')
        .order('created_at', { ascending: true })
      if (error) throw error
      return ((data ?? []) as VentaCuentaCorrienteSaldo[]).map((v) => ({
        id: v.id,
        etiqueta: etiquetaVenta(v),
        detalle: [formatFechaCortaLocal(v.created_at), v.estado_interno ? 'consumo interno' : null].filter(Boolean).join(' · '),
        saldo: Number(v.saldo_pendiente),
      }))
    },
  })
}

// Comprobantes del proveedor que se pueden compensar: con saldo, no anulados, no NC. Más viejos primero.
export function useFacturasParaCompensar(supabase: SupabaseClient, proveedorId: string | null) {
  return useQuery({
    queryKey: compensacionQueryKeys.facturas(proveedorId ?? ''),
    enabled: Boolean(proveedorId),
    queryFn: async (): Promise<CandidatoCompensacion[]> => {
      const { data, error } = await supabase
        .from('facturas_compra_saldo')
        .select('*')
        .eq('proveedor_id', proveedorId!)
        .eq('anulada', false)
        .neq('tipo_comprobante', 'nota_credito')
        .gt('saldo_pendiente', 0)
        .order('fecha_comprobante', { ascending: true })
        .order('created_at', { ascending: true })
      if (error) throw error
      return ((data ?? []) as FacturaCompraSaldo[]).map((f) => ({
        id: f.id,
        etiqueta: etiquetaComprobanteCompra(f),
        detalle: formatFechaCorta(f.fecha_comprobante),
        saldo: Number(f.saldo_pendiente),
      }))
    },
  })
}

// Reparto de la vista previa: más viejos primero, igual que fn_compensar.
export function repartirCompensacion(candidatos: CandidatoCompensacion[], idsElegidos: Set<string>, monto: number) {
  let resto = Math.round(Math.max(monto, 0) * 100)
  const filas: { candidato: CandidatoCompensacion; aplica: number; queda: number }[] = []
  for (const c of candidatos) {
    if (!idsElegidos.has(c.id) || resto <= 0) continue
    const saldo = Math.round(c.saldo * 100)
    const aplica = Math.min(saldo, resto)
    filas.push({ candidato: c, aplica: aplica / 100, queda: (saldo - aplica) / 100 })
    resto -= aplica
  }
  return filas
}

export function totalElegido(candidatos: CandidatoCompensacion[], idsElegidos: Set<string>) {
  return redondear(candidatos.filter((c) => idsElegidos.has(c.id)).reduce((acc, c) => acc + c.saldo, 0))
}

// Todo lo que cambia con una compensación: las dos cuentas y las listas de candidatos.
export function invalidarCompensacion(queryClient: QueryClient, ids: { proveedorId?: string | null; clienteId?: string | null }) {
  return Promise.all([
    ids.proveedorId ? invalidarCuentaProveedor(queryClient, ids.proveedorId) : null,
    ids.clienteId ? invalidarCuentaCliente(queryClient, ids.clienteId) : null,
    queryClient.invalidateQueries({ queryKey: proveedorQueryKeys.saldos }),
    queryClient.invalidateQueries({ queryKey: clienteQueryKeys.saldos }),
    queryClient.invalidateQueries({ queryKey: compensacionQueryKeys.todo }),
    queryClient.invalidateQueries({ queryKey: ['consumo-interno'] }),
    queryClient.invalidateQueries({ queryKey: ['cheques-emitidos'] }),
  ])
}

// ── Pago a proveedor con compensación (v4) ──
export type RegistrarPagoProveedorV4Input = {
  proveedorId: string
  clienteId: string | null // vinculado, para refrescar su cuenta
  monto: number // plata (suma de los medios)
  medios: MedioPagoForm[]
  facturaIds?: string[]
  notaCreditoIds?: string[]
  origen: OrigenEgreso
  fecha?: string | null
  nota?: string | null
  ajusteRedondeo?: number
  compensacion: { monto: number; ventaIds: string[] } | null
}

export function registrarPagoProveedorV4(supabase: SupabaseClient, input: RegistrarPagoProveedorV4Input) {
  return supabase.rpc('registrar_pago_proveedor_v4', {
    p_proveedor_id: input.proveedorId,
    p_medios: payloadMedios(input.medios),
    p_factura_ids: input.facturaIds?.length ? input.facturaIds : null,
    p_nota_credito_ids: input.notaCreditoIds?.length ? input.notaCreditoIds : null,
    p_origen: input.origen,
    p_cierre_caja_id: null,
    p_fecha: input.fecha || null,
    p_nota: input.nota?.trim() || null,
    p_monto: input.monto,
    p_ajuste_redondeo: input.ajusteRedondeo ?? 0,
    p_compensacion:
      input.compensacion && input.compensacion.monto > 0
        ? { monto: input.compensacion.monto, venta_ids: input.compensacion.ventaIds }
        : null,
  })
}

export function useRegistrarPagoProveedorV4(supabase: SupabaseClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: RegistrarPagoProveedorV4Input) => {
      const { data, error, status } = await registrarPagoProveedorV4(supabase, input)
      if (error) throw new ErrorRegistrarPago(error, status)
      return data as { compensacion_id: string | null; compensado: number; pago: unknown }
    },
    onSuccess: (_d, input) => invalidarCompensacion(queryClient, { proveedorId: input.proveedorId, clienteId: input.clienteId }),
  })
}

// ── Cobro a cliente con compensación (v2) ──
export type RegistrarCobroClienteV2Input = {
  clienteId: string
  proveedorId: string | null // vinculado, para refrescar su cuenta
  monto: number
  medios: MedioPagoForm<FormaPagoCobro>[]
  ventaIds?: string[]
  origen: OrigenEgreso
  fecha?: string | null
  nota?: string | null
  ajusteRedondeo?: number
  compensacion: { monto: number; facturaIds: string[] } | null
}

export function useRegistrarCobroClienteV2(supabase: SupabaseClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: RegistrarCobroClienteV2Input) => {
      const { data, error, status } = await supabase.rpc('registrar_cobro_cliente_v2', {
        p_cliente_id: input.clienteId,
        p_medios: payloadMediosCobro(input.medios),
        p_venta_ids: input.ventaIds?.length ? input.ventaIds : null,
        p_origen: input.origen,
        p_fecha: input.origen === 'general' ? input.fecha || null : null,
        p_nota: input.nota?.trim() || null,
        p_monto: input.monto,
        p_ajuste_redondeo: input.ajusteRedondeo ?? 0,
        p_compensacion:
          input.compensacion && input.compensacion.monto > 0
            ? { monto: input.compensacion.monto, factura_ids: input.compensacion.facturaIds }
            : null,
      })
      if (error) throw new ErrorRegistrarPago(error, status)
      return data as { compensacion_id: string | null; compensado: number; cobro: unknown }
    },
    onSuccess: (_d, input) => invalidarCompensacion(queryClient, { proveedorId: input.proveedorId, clienteId: input.clienteId }),
  })
}

// ── Liquidar sueldo ──
export type LiquidarSueldoInput = {
  proveedorId: string
  clienteId: string
  periodo: string // 'AAAA-MM' (mes que se liquida)
  concepto: string // 'Sueldo', 'Aguinaldo', …
  monto: number
  fecha: string
  medios: MedioPagoForm[]
  compensacion: { monto: number; ventaIds: string[] } | null
  nota?: string | null
}

export type LiquidarSueldoResultado = {
  factura_id: string
  numero: string
  monto: number
  compensado: number
  pagado: number
  pendiente: number
}

export function useLiquidarSueldo(supabase: SupabaseClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: LiquidarSueldoInput) => {
      const { data, error, status } = await supabase.rpc('liquidar_sueldo', {
        p_proveedor_id: input.proveedorId,
        p_periodo: `${input.periodo}-01`,
        p_monto: input.monto,
        p_medios: payloadMedios(input.medios),
        p_compensacion:
          input.compensacion && input.compensacion.monto > 0
            ? { monto: input.compensacion.monto, venta_ids: input.compensacion.ventaIds }
            : null,
        p_fecha: input.fecha || null,
        p_concepto: input.concepto.trim() || 'Sueldo',
        p_nota: input.nota?.trim() || null,
      })
      if (error) throw new ErrorRegistrarPago(error, status)
      return data as LiquidarSueldoResultado
    },
    onSuccess: (_d, input) => invalidarCompensacion(queryClient, { proveedorId: input.proveedorId, clienteId: input.clienteId }),
  })
}

// ── Revertir una compensación (los dos lados) ──
export function useRevertirCompensacion(supabase: SupabaseClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: { compensacionId: string; motivo: string; proveedorId?: string | null; clienteId?: string | null }) => {
      const { data, error } = await supabase.rpc('revertir_compensacion', {
        p_compensacion_id: input.compensacionId,
        p_motivo: input.motivo.trim(),
      })
      if (error) throw error
      return data as { compensacion_id: string; monto: number; ventas_reabiertas: string[] }
    },
    onSuccess: async (_d, input) => {
      // La reversión toca las dos cuentas: si solo se conoce un lado, se busca el otro.
      const { data } = await supabase
        .from('compensaciones')
        .select('cliente_id, proveedor_id')
        .eq('id', input.compensacionId)
        .maybeSingle()
      const fila = data as { cliente_id: string; proveedor_id: string } | null
      await invalidarCompensacion(queryClient, {
        proveedorId: input.proveedorId ?? fila?.proveedor_id,
        clienteId: input.clienteId ?? fila?.cliente_id,
      })
    },
  })
}

// ── Vincular / desvincular ──
export function useVincularProveedorCliente(supabase: SupabaseClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: { clienteId: string; proveedorId: string | null }) => {
      const { data, error } = await supabase.rpc('vincular_proveedor_cliente', {
        p_cliente_id: input.clienteId,
        p_proveedor_id: input.proveedorId,
      })
      if (error) throw error
      return data as string // id del proveedor vinculado
    },
    onSuccess: (proveedorId, input) => invalidarCompensacion(queryClient, { proveedorId, clienteId: input.clienteId }),
  })
}

export function useDesvincularProveedorCliente(supabase: SupabaseClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: { proveedorId: string; clienteId: string }) => {
      const { error } = await supabase.rpc('desvincular_proveedor_cliente', { p_proveedor_id: input.proveedorId })
      if (error) throw error
    },
    onSuccess: (_d, input) => invalidarCompensacion(queryClient, input),
  })
}

// Proveedores que se pueden vincular a un cliente (sin vínculo). Los que coinciden en CUIT van primero.
export function useProveedoresVinculables(supabase: SupabaseClient, cuit: string | null, habilitado: boolean) {
  return useQuery({
    queryKey: ['compensacion', 'vinculables', cuit ?? ''],
    enabled: habilitado,
    queryFn: async () => {
      const { data, error } = await supabase
        .from('proveedores')
        .select('id, razon_social, cuit')
        .is('cliente_id', null)
        .order('razon_social')
      if (error) throw error
      const filas = (data ?? []) as { id: string; razon_social: string; cuit: string | null }[]
      const limpio = (s: string | null) => (s ?? '').replace(/\D/g, '')
      const c = limpio(cuit)
      return filas
        .map((f) => ({ ...f, coincideCuit: c !== '' && limpio(f.cuit) === c }))
        .sort((a, b) => Number(b.coincideCuit) - Number(a.coincideCuit) || a.razon_social.localeCompare(b.razon_social))
    },
  })
}

export const COMPENSACION_LABEL = 'Compensación'
