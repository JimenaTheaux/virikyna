// Carga de factura de compra y pago a proveedor — lógica compartida entre Virikyna Local
// (escritorio) y Virikyna Inventario (celular), ver docs/04_modulos_y_funciones.md módulo 6
// y los RPCs `cargar_factura_compra` / `registrar_pago_proveedor` (docs/06_estructura_de_datos.md).
// Cada app solo arma la UI y llama a estas funciones con su propio cliente de Supabase —
// el cálculo de totales y el mapeo de payload viven acá una sola vez.

import { useEffect, useState } from 'react'
import type { PostgrestError, SupabaseClient } from '@supabase/supabase-js'
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import type {
  CategoriaEgreso,
  FacturaCompraItem,
  FacturaCompraSaldo,
  FormaPagoCabecera,
  FormaPagoCompra,
  FormaPagoEgreso,
  LetraComprobanteCompra,
  OrigenEgreso,
  PagoProveedor,
  PagoProveedorAplicacion,
  PagoProveedorMedio,
  Producto,
  ProveedorSaldo,
  RegistrarPagoProveedorV2Resultado,
  TipoComprobanteCompra,
  TipoCompra,
  UbicacionStock,
} from '../types/database'
import type { ProductoPrecioActual } from './precios'
import {
  aAlicuotaIvaCompra,
  alicuotaDefault,
  alicuotaParaProducto,
  itemsValidosFacturaCompra,
  type AlicuotaIvaCompra,
} from './totalesCompra'
import { fechaHoyISO, formatCurrency, formatFechaCorta } from './format'
import { textoParaBuscar } from './texto'
import { nombresPorId } from './perfiles'
import { payloadMedios, type MedioPagoForm } from './mediosPago'

// Alícuota de IVA, totales y validez de ítems (docs/45): viven en lib/totalesCompra.ts (sin imports,
// para los tests) y se exportan desde acá como siempre.
export * from './totalesCompra'

// Etiquetas únicas para tipo de comprobante de compra — todas las pantallas (carga, listados,
// detalle, cuenta corriente) leen de acá, así un tipo nuevo (ej. presupuesto, docs/31) aparece en
// todas a la vez. TIPOS_COMPROBANTE_COMPRA fija el orden de los selects.
export const TIPO_COMPROBANTE_COMPRA_LABEL: Record<TipoComprobanteCompra, string> = {
  factura: 'Factura',
  remito: 'Remito',
  cupon: 'Cupón',
  presupuesto: 'Presupuesto',
  nota_credito: 'Nota de crédito',
  nota_debito: 'Nota de débito',
}

export const TIPOS_COMPROBANTE_COMPRA: TipoComprobanteCompra[] = [
  'factura',
  'remito',
  'cupon',
  'presupuesto',
  'nota_credito',
  'nota_debito',
]

// Tipo de compra (docs/53): se elige a mano al cargar y no cambia después. Mismas etiquetas en el
// selector de carga, el chip de listados y el filtro de la cuenta corriente.
export const TIPO_COMPRA_LABEL: Record<TipoCompra, string> = {
  articulos: 'Artículos',
  servicios: 'Servicios',
}

export const TIPOS_COMPRA: TipoCompra[] = ['articulos', 'servicios']

export const OPCIONES_TIPO_COMPRA = TIPOS_COMPRA.map((t) => ({ value: t, label: TIPO_COMPRA_LABEL[t] }))

// Comprobantes viejos (antes de docs/53) o una base sin la columna todavía: son artículos.
export function tipoCompraDe(c: { tipo_compra?: TipoCompra | null }): TipoCompra {
  return c.tipo_compra === 'servicios' ? 'servicios' : 'articulos'
}

export const FORMA_PAGO_EGRESO_LABEL: Record<FormaPagoEgreso, string> = {
  efectivo: 'Efectivo',
  transferencia: 'Transferencia',
  cheque: 'Cheque',
  echeq: 'E-cheq',
}

export const FORMAS_PAGO_EGRESO = Object.keys(FORMA_PAGO_EGRESO_LABEL) as FormaPagoEgreso[]

// Forma de pago de la cabecera de un pago a proveedor: además de los medios, 'mixto' (docs/65).
// No es una opción para elegir: sale sola cuando el pago tiene más de un medio.
export const FORMA_PAGO_CABECERA_LABEL: Record<FormaPagoCabecera, string> = {
  ...FORMA_PAGO_EGRESO_LABEL,
  mixto: 'Mixto',
}

// Medio de un pago, lo que muestran los listados (cuenta corriente, detalle de factura, Historial).
export type MedioDePago = Pick<PagoProveedorMedio, 'id' | 'medio' | 'monto' | 'numero' | 'banco' | 'fecha_pago' | 'orden'> & {
  cuenta?: { nombre: string } | null // docs/77: de qué cuenta salió la transferencia
}

// Embed de los medios en un select de pagos_proveedor (requiere docs/65).
export const SELECT_MEDIOS_PAGO = 'medios:pagos_proveedor_medios!pagos_proveedor_medios_pago_proveedor_id_fkey(id, medio, monto, numero, banco, fecha_pago, orden, cuenta:cuentas(nombre))'

export function ordenarMedios<T extends { orden: number }>(medios: T[] | null | undefined): T[] {
  return [...(medios ?? [])].sort((a, b) => a.orden - b.orden)
}

// Rótulo del ajuste por redondeo (docs/71, D1): el mismo en comprobantes, pagos, cobros e Historial.
// Con signo se muestra con formatAjuste (lib/format.ts): "−$ 0,02" / "+$ 0,05".
export const AJUSTE_REDONDEO_LABEL = 'Ajuste por redondeo'

// "Cheque N° 123", "Transferencia", "Mixto (3 medios)". Sin forma de pago = ajuste solo (docs/71).
export function etiquetaFormaPago(pago: {
  forma_pago: FormaPagoCabecera | null
  cheque_numero: string | null
  medios?: { medio: FormaPagoEgreso; cuenta?: { nombre: string } | null }[] | null
}): string {
  if (pago.forma_pago === null) return AJUSTE_REDONDEO_LABEL
  if (pago.forma_pago === 'mixto') {
    const n = pago.medios?.length ?? 0
    return n > 0 ? `Mixto (${n} medios)` : 'Mixto'
  }
  // docs/77: "Transferencia · Galicia" cuando se sabe de qué cuenta salió.
  const cuenta = pago.forma_pago === 'transferencia' ? pago.medios?.[0]?.cuenta?.nombre : null
  return `${FORMA_PAGO_CABECERA_LABEL[pago.forma_pago]}${pago.cheque_numero ? ` N° ${pago.cheque_numero}` : ''}${cuenta ? ` · ${cuenta}` : ''}`
}

// "Cheque N° 123 · Nación · vence 26/11" para un renglón del detalle de medios.
export function etiquetaMedio(m: Pick<MedioDePago, 'medio' | 'numero' | 'banco' | 'cuenta'>): string {
  return [FORMA_PAGO_EGRESO_LABEL[m.medio] + (m.numero ? ` N° ${m.numero}` : ''), m.banco, m.cuenta?.nombre].filter(Boolean).join(' · ')
}

export function esCheque(formaPago: FormaPagoEgreso): boolean {
  return formaPago === 'cheque' || formaPago === 'echeq'
}

// "Factura A 0001-00012345" — tipo + letra + punto de venta-número, lo que haya cargado.
export function etiquetaComprobanteCompra(
  c: Pick<FacturaCompraSaldo, 'tipo_comprobante' | 'letra' | 'punto_venta' | 'numero_comprobante'>,
): string {
  const numero = [c.punto_venta, c.numero_comprobante].filter(Boolean).join('-')
  return [TIPO_COMPROBANTE_COMPRA_LABEL[c.tipo_comprobante] ?? c.tipo_comprobante, c.letra, numero || 'sin número']
    .filter(Boolean)
    .join(' ')
}

export type ItemFacturaCompra = {
  key: string
  productoId: string | null
  descripcion: string
  cantidad: string
  precioUnitarioSinIva: string
  descuentoPorcentaje: string
  ubicacion: UbicacionStock
  // docs/79: IVA de esta fila (21 o exento). Sin dato (borradores viejos) vale el del comprobante.
  ivaAlicuota?: AlicuotaIvaCompra
}

export function nuevoItemFacturaCompra(): ItemFacturaCompra {
  return {
    key: crypto.randomUUID(),
    productoId: null,
    descripcion: '',
    cantidad: '1',
    precioUnitarioSinIva: '',
    descuentoPorcentaje: '0',
    ubicacion: 'local',
  }
}

// Extiende el ítem "real" (el que viaja al RPC `cargar_factura_compra`) con campos que
// solo existen para la UI de la planilla/tarjeta de carga y nunca se envían al backend:
// - marca: para ítems vinculados al catálogo es puramente informativa (ya vive en producto.marca,
//   recuperable vía producto_id); para ítems libres se pega dentro de `descripcion` recién al
//   guardar (ver integrarMarcaEnItemsLibres), porque no existe una columna de marca por ítem.
// - codigoBarras: solo dispara la búsqueda de producto, no se persiste (un ítem libre no tiene
//   código de barras propio en el catálogo).
// - productoPrecio: costo, márgenes, IVA, proveedor y precio de venta del producto vinculado, tal
//   como estaban al elegirlo — para avisar cómo cambia el precio de venta al guardar
//   (cambiosPrecioFactura, lib/precios.ts). null en ítems libres.
// - productoInactivo (docs/33): ítem copiado de otra factura cuyo producto hoy está inactivo.
//   Bloquea el guardado (problemasItemsFacturaCompra) hasta "Usarlo igual" o elegir otro producto.
export type ItemFacturaCompraUI = ItemFacturaCompra & {
  marca: string
  codigoBarras: string
  productoPrecio: ProductoPrecioActual | null
  productoInactivo?: boolean
}

// docs/79: `ivaAlicuota` = la del comprobante en ese momento (las filas nuevas arrancan con ella).
export function nuevoItemFacturaCompraUI(ivaAlicuota?: AlicuotaIvaCompra): ItemFacturaCompraUI {
  return {
    ...nuevoItemFacturaCompra(),
    ...(ivaAlicuota === undefined ? {} : { ivaAlicuota }),
    marca: '',
    codigoBarras: '',
    productoPrecio: null,
  }
}

export type ProblemaItemFacturaCompra = { key: string; numero: number; mensaje: string }

// Una fila con algo tipeado. La fila en blanco (cantidad 1 por defecto) no cuenta.
function itemFacturaEmpezado(it: ItemFacturaCompraUI): boolean {
  return (
    it.descripcion.trim() !== '' ||
    it.codigoBarras.trim() !== '' ||
    it.marca.trim() !== '' ||
    (Number(it.precioUnitarioSinIva) || 0) > 0 ||
    (Number(it.descuentoPorcentaje) || 0) > 0
  )
}

// Cambiar artículos ↔ servicios limpia los ítems (docs/53): se pide confirmar solo si hay algo cargado.
export function hayItemsCargadosFacturaCompra(items: ItemFacturaCompraUI[]): boolean {
  return items.some(itemFacturaEmpezado)
}

export function mensajeSinItemsFacturaCompra(tipoCompra: TipoCompra): string {
  return tipoCompra === 'servicios'
    ? 'Agregá al menos un ítem con descripción e importe.'
    : 'Agregá al menos un ítem con descripción y cantidad mayor a cero.'
}

// Ítems que el usuario empezó a cargar pero que itemsValidosFacturaCompra descartaría al guardar
// — antes se perdían en silencio (ej. un código escaneado que no existía, con cantidad y precio
// cargados, pero sin producto). Una fila totalmente en blanco (cantidad 1 por defecto) no cuenta:
// esa se ignora como siempre. Se valida antes de guardar y bloquea hasta resolverlo.
// Servicios (docs/53): solo descripción e importe (precioUnitarioSinIva, la cantidad queda en 1).
// Empezado = tiene descripción o importe; entonces necesita las dos cosas.
export function problemasItemsFacturaCompra(
  items: ItemFacturaCompraUI[],
  tipoCompra: TipoCompra = 'articulos',
): ProblemaItemFacturaCompra[] {
  const problemas: ProblemaItemFacturaCompra[] = []
  if (tipoCompra === 'servicios') {
    items.forEach((it, i) => {
      const numero = i + 1
      const tieneDescripcion = it.descripcion.trim() !== ''
      const tieneImporte = (Number(it.precioUnitarioSinIva) || 0) > 0
      if (!tieneDescripcion && !tieneImporte) return
      if (!tieneDescripcion) {
        problemas.push({ key: it.key, numero, mensaje: `El ítem ${numero} no tiene descripción.` })
      } else if (!tieneImporte) {
        problemas.push({ key: it.key, numero, mensaje: `El ítem ${numero} no tiene importe — completalo o quitá el ítem.` })
      }
    })
    return problemas
  }
  items.forEach((it, i) => {
    const numero = i + 1
    const tieneProducto = it.descripcion.trim() !== ''
    if (!itemFacturaEmpezado(it)) return
    if (!tieneProducto) {
      problemas.push({ key: it.key, numero, mensaje: `El ítem ${numero} no tiene producto seleccionado.` })
    } else if (it.productoId && it.productoInactivo) {
      problemas.push({
        key: it.key,
        numero,
        mensaje: `El ítem ${numero} usa un producto inactivo — tocá "Usarlo igual" o elegí otro.`,
      })
    } else if (!(Number(it.cantidad) > 0)) {
      problemas.push({ key: it.key, numero, mensaje: `El ítem ${numero} tiene cantidad 0 — completala o quitá el ítem.` })
    }
  })
  return problemas
}

// Ítems que se van a guardar sin producto del inventario: no suman stock ni actualizan costo.
// Antes pasaban sin aviso — un nombre tipeado sin elegirlo del desplegable quedaba libre y la
// mercadería no entraba al stock (docs/50). Al guardar se pide confirmarlos (escritorio y celular).
export function itemsLibresFacturaCompra<T extends ItemFacturaCompra>(items: T[]): T[] {
  return itemsValidosFacturaCompra(items).filter((it) => !it.productoId)
}

// `accion` (docs/55): una factura suma stock; una NC con devolución de mercadería lo resta.
export function mensajeItemsLibresFacturaCompra(
  libres: Pick<ItemFacturaCompra, 'descripcion'>[],
  accion: 'suma' | 'resta' = 'suma',
): string {
  const nombres = libres.map((it) => it.descripcion.trim().toUpperCase()).join(', ')
  const verbo = accion === 'resta' ? 'restar' : 'sumar'
  return libres.length === 1
    ? `"${nombres}" no está vinculado a ningún producto del inventario: no va a ${verbo} stock. Si es mercadería, volvé, elegila de la lista o tocá "Crear producto nuevo". Guardá igual solo si es un concepto sin stock (flete, ajuste, varios).`
    : `${libres.length} ítems no están vinculados a ningún producto del inventario y no van a ${verbo} stock: ${nombres}. Si son mercadería, volvé, elegilos de la lista o tocá "Crear producto nuevo". Guardá igual solo si son conceptos sin stock (flete, ajuste, varios).`
}

// Qué hace el comprobante con el stock (docs/53 y docs/55): servicios y una NC sin devolución no lo
// tocan; una NC de artículos con "Devolución de mercadería" lo resta; el resto lo suma.
export function accionStockFacturaCompra(v: {
  tipoComprobante: TipoComprobanteCompra
  tipoCompra: TipoCompra
  devuelveMercaderia: boolean
}): 'suma' | 'resta' | null {
  if (v.tipoCompra === 'servicios') return null
  if (v.tipoComprobante === 'nota_credito') return v.devuelveMercaderia ? 'resta' : null
  return 'suma'
}

// El checkbox "Devolución de mercadería" solo existe en una NC de artículos.
export function puedeDevolverMercaderia(tipoComprobante: TipoComprobanteCompra, tipoCompra: TipoCompra): boolean {
  return tipoComprobante === 'nota_credito' && tipoCompra === 'articulos'
}

// Un ítem libre (sin producto_id) no tiene columna propia de marca en la factura — la pegamos
// dentro de la descripción para no perderla. Un ítem vinculado al catálogo no la necesita ahí:
// ya se recupera vía producto_id → producto.marca.
export function integrarMarcaEnItemsLibres<T extends ItemFacturaCompra & { marca: string }>(items: T[]): T[] {
  return items.map((it) =>
    !it.productoId && it.marca.trim() ? { ...it, descripcion: `${it.descripcion.trim()} - ${it.marca.trim()}` } : it,
  )
}

export type CargarFacturaCompraInput = {
  proveedorId: string
  tipoComprobante: TipoComprobanteCompra
  letra: LetraComprobanteCompra | null
  puntoVenta: string | null
  numeroComprobante: string | null
  fechaComprobante: string
  fechaFiscal: string | null
  formaPago: FormaPagoCompra
  ivaAlicuota: AlicuotaIvaCompra // docs/45
  tipoCompra?: TipoCompra // docs/53; sin dato = artículos
  items: ItemFacturaCompra[]
  copiadaDeId?: string | null // docs/33: factura de la que se copió esta
  borradorId?: string | null // docs/54: el RPC lo borra en la misma transacción
  devuelveMercaderia?: boolean // docs/55: solo NC de artículos; resta stock
  ajusteRedondeo?: number // docs/71: con signo, fuera del IVA; 0 o sin dato = sin ajuste
}

// Mensaje del RPC cuando el borrador que se confirma ya no existe (docs/54): otro lo confirmó o lo
// eliminó. La factura NO se cargó; el formulario ofrece guardarla igual, sin borrador.
export function esBorradorInexistente(error: { message?: string } | null | undefined): boolean {
  return Boolean(error?.message?.startsWith('El borrador ya no existe'))
}

// Parámetros comunes a `cargar_factura_compra` y `cargar_factura_compra_contado` (docs/57).
// p_copiada_de_id solo viaja cuando hay copia (el RPC le pone default NULL, docs/33).
// p_iva_alicuota viaja siempre (docs/45): el default del RPC (21) es solo para las apps viejas.
// p_tipo_compra solo viaja en servicios (docs/53): artículos es el default del RPC. En servicios
// cada ítem va sin producto y con cantidad 1 (el RPC rechaza otra cosa).
function parametrosFacturaCompra(input: CargarFacturaCompraInput) {
  const servicios = input.tipoCompra === 'servicios'
  return {
    ...(input.copiadaDeId ? { p_copiada_de_id: input.copiadaDeId } : {}),
    ...(servicios ? { p_tipo_compra: 'servicios' } : {}),
    ...(input.borradorId ? { p_borrador_id: input.borradorId } : {}),
    // docs/71: solo viaja si hay ajuste (el RPC tiene default 0).
    ...(input.ajusteRedondeo ? { p_ajuste_redondeo: input.ajusteRedondeo } : {}),
    p_iva_alicuota: input.ivaAlicuota,
    p_proveedor_id: input.proveedorId,
    p_tipo_comprobante: input.tipoComprobante,
    p_letra: input.letra,
    p_punto_venta: input.puntoVenta,
    p_numero_comprobante: input.numeroComprobante,
    p_fecha_comprobante: input.fechaComprobante,
    p_fecha_fiscal: input.fechaFiscal,
    p_items: itemsValidosFacturaCompra(input.items).map((it) => ({
      producto_id: servicios ? null : it.productoId,
      descripcion: it.descripcion.trim(),
      cantidad: servicios ? 1 : Number(it.cantidad),
      precio_unitario_sin_iva: Number(it.precioUnitarioSinIva) || 0,
      descuento_porcentaje: Number(it.descuentoPorcentaje) || 0,
      ubicacion: it.ubicacion,
      // docs/79: IVA de cada fila; sin dato, el del comprobante.
      iva_alicuota: it.ivaAlicuota ?? input.ivaAlicuota,
    })),
  }
}

// Único punto de llamada al RPC `cargar_factura_compra` — arma el payload de ítems, el
// cálculo de totales y la actualización de stock quedan del lado de la función SQL.
export function cargarFacturaCompra(supabase: SupabaseClient, input: CargarFacturaCompraInput) {
  return supabase.rpc('cargar_factura_compra', {
    ...parametrosFacturaCompra(input),
    // docs/55: solo viaja marcado (y donde corresponde); sin él, una NC no toca el stock.
    ...(input.devuelveMercaderia && puedeDevolverMercaderia(input.tipoComprobante, input.tipoCompra ?? 'articulos')
      ? { p_devuelve_mercaderia: true }
      : {}),
    p_forma_pago: input.formaPago,
  })
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Pago de contado al cargar (docs/57): factura + pago en efectivo + egreso en una transacción
// ─────────────────────────────────────────────────────────────────────────────────────────────

// De qué caja sale la plata: 'turno' = cajón de Local (entra en su cierre), 'general' = Caja Gestión.
export const CAJA_ORIGEN_LABEL: Record<OrigenEgreso, string> = {
  turno: 'Caja Local',
  general: 'Caja Gestión',
}

export const MENSAJE_SIN_CAJA_CONTADO = 'Abrí la caja para pagar de contado'

// Contado se paga al guardar; una NC no se paga (queda siempre en cuenta corriente).
export function pagaDeContado(formaPago: FormaPagoCompra, tipoComprobante: TipoComprobanteCompra): boolean {
  return formaPago === 'contado' && tipoComprobante !== 'nota_credito'
}

// Caja de Local abierta = una apertura sin Cierre Z (mismo criterio que AbrirCajaCard y el RPC).
export async function hayCajaAbierta(supabase: SupabaseClient): Promise<boolean> {
  const { data, error } = await supabase.from('aperturas_caja').select('id').is('cierre_z_id', null).limit(1)
  if (error) throw error
  return (data ?? []).length > 0
}

// Texto del diálogo previo a guardar (una línea por dato; los ConfirmDialog respetan los saltos).
export function mensajeConfirmacionContado(v: {
  proveedor: string
  monto: number
  origen: OrigenEgreso
  usuario: string
}): string {
  return [
    `Se registrará pago a ${v.proveedor}`,
    `Monto: ${formatCurrency(v.monto)} · Efectivo`,
    `Desde: ${CAJA_ORIGEN_LABEL[v.origen]} · ${formatFechaCorta(fechaHoyISO())}`,
    `Usuario: ${v.usuario}`,
  ].join('\n')
}

export function mensajeContadoGuardado(monto: number): string {
  return `Factura cargada y pago registrado · ${formatCurrency(monto)}`
}

export type CargarFacturaCompraContadoResultado = { factura_id: string; pago_id: string; monto: number }

// Único punto de llamada a `cargar_factura_compra_contado` (docs/57). El monto lo calcula el
// servidor (el total de la factura); el pago queda a nombre del usuario logueado. Sin devolución
// de mercadería: el RPC rechaza una NC.
export function cargarFacturaCompraContado(
  supabase: SupabaseClient,
  input: Omit<CargarFacturaCompraInput, 'formaPago' | 'devuelveMercaderia'> & { origen: OrigenEgreso },
) {
  return supabase.rpc('cargar_factura_compra_contado', {
    ...parametrosFacturaCompra({ ...input, formaPago: 'contado' }),
    p_origen: input.origen,
  })
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Copiar una factura (docs/33): precarga del formulario desde una factura ya cargada
// ─────────────────────────────────────────────────────────────────────────────────────────────

// Factura de origen de una copia, para el "Copia de Factura A 0001-123" del formulario.
export type OrigenCopiaFactura = { id: string; etiqueta: string; anulada: boolean }

// Estado completo del formulario de carga (escritorio y celular). `copiaDe` null = carga nueva.
export type ValoresFacturaCompra = {
  proveedorId: string
  tipoComprobante: TipoComprobanteCompra
  letra: LetraComprobanteCompra | ''
  puntoVenta: string
  numeroComprobante: string
  fechaComprobante: string
  fechaFiscal: string
  formaPago: FormaPagoCompra
  ivaAlicuota: AlicuotaIvaCompra // docs/45
  tipoCompra: TipoCompra // docs/53
  devuelveMercaderia: boolean // docs/55: NC de artículos; default desmarcado
  ajusteRedondeo: string // docs/71: string normalizado del MontoInput ('' = sin ajuste)
  items: ItemFacturaCompraUI[]
  copiaDe: OrigenCopiaFactura | null
}

export function valoresFacturaCompraVacios(): ValoresFacturaCompra {
  return {
    proveedorId: '',
    tipoComprobante: 'factura',
    letra: '',
    puntoVenta: '',
    numeroComprobante: '',
    fechaComprobante: fechaHoyISO(),
    fechaFiscal: '',
    // docs/57: contado registra el pago al guardar; por defecto, cuenta corriente.
    formaPago: 'cuenta_corriente',
    ivaAlicuota: alicuotaDefault('factura'),
    tipoCompra: 'articulos',
    devuelveMercaderia: false,
    ajusteRedondeo: '',
    items: [nuevoItemFacturaCompraUI()],
    copiaDe: null,
  }
}

type ProductoDeItemCopia = Pick<
  Producto,
  | 'id'
  | 'nombre'
  | 'marca'
  | 'codigo_barras'
  | 'estado'
  | 'costo'
  | 'margen_1'
  | 'margen_2'
  | 'iva_porcentaje'
  | 'proveedor_id'
  | 'precio_venta'
  | 'precio_manual'
  | 'no_inventariable'
>

export type FacturaParaCopiar = FacturaCompraSaldo & {
  items: (FacturaCompraItem & { producto: ProductoDeItemCopia | null })[]
}

// Cabecera (vista con saldo, así se sabe si está anulada) + ítems con el producto ACTUAL de cada
// uno: nombre, marca, código, estado y lo necesario para anticipar el precio de venta.
// Ítems en el orden en que se cargaron (columna orden, docs/72). Antes no había columna de orden y el
// id es un UUID al azar: ordenar por id los mezclaba.
export async function obtenerFacturaParaCopiar(supabase: SupabaseClient, id: string): Promise<FacturaParaCopiar> {
  const [facturaRes, itemsRes] = await Promise.all([
    supabase.from('facturas_compra_saldo').select('*').eq('id', id).maybeSingle(),
    supabase
      .from('facturas_compra_items')
      .select(
        '*, producto:productos(id, nombre, marca, codigo_barras, estado, costo, margen_1, margen_2, iva_porcentaje, proveedor_id, precio_venta, precio_manual, no_inventariable)',
      )
      .eq('factura_compra_id', id)
      .order('orden'),
  ])
  if (facturaRes.error) throw facturaRes.error
  if (itemsRes.error) throw itemsRes.error
  if (!facturaRes.data) throw new Error('No se encontró la factura que querías copiar.')
  return { ...(facturaRes.data as FacturaCompraSaldo), items: (itemsRes.data ?? []) as FacturaParaCopiar['items'] }
}

// Valores iniciales de una copia: se copian proveedor, tipo, letra, punto de venta, forma de pago,
// alícuota de IVA (la del original, no el default del tipo — docs/45) e ítems; número, fecha del
// comprobante y fecha fiscal quedan vacíos (son de la factura nueva).
// Cada ítem conserva cantidad, precio, descuento y depósito de la factura original. Un ítem
// vinculado toma nombre/marca/código actuales del producto; un ítem libre conserva su descripción
// tal cual (la marca ya viene pegada ahí, ver integrarMarcaEnItemsLibres).
export function facturaACopia(factura: FacturaParaCopiar): ValoresFacturaCompra {
  const items = factura.items.map((it): ItemFacturaCompraUI => {
    const p = it.producto
    return {
      key: crypto.randomUUID(),
      productoId: p ? p.id : null,
      descripcion: p ? p.nombre : it.descripcion,
      marca: p?.marca ?? '',
      codigoBarras: p?.codigo_barras ?? '',
      cantidad: String(it.cantidad),
      precioUnitarioSinIva: String(it.precio_unitario_sin_iva),
      descuentoPorcentaje: String(it.descuento_porcentaje),
      ubicacion: it.ubicacion,
      ivaAlicuota: aAlicuotaIvaCompra(it.iva_alicuota ?? factura.iva_alicuota), // docs/79
      productoPrecio: p
        ? {
            costo: p.costo === null ? null : Number(p.costo),
            margen_1: Number(p.margen_1),
            margen_2: Number(p.margen_2),
            iva_porcentaje: Number(p.iva_porcentaje),
            proveedor_id: p.proveedor_id,
            precio_venta: Number(p.precio_venta),
            precio_manual: p.precio_manual === null ? null : Number(p.precio_manual),
            no_inventariable: !!p.no_inventariable, // docs/80
          }
        : null,
      productoInactivo: p?.estado === 'inactivo',
    }
  })
  return {
    proveedorId: factura.proveedor_id,
    tipoComprobante: factura.tipo_comprobante,
    letra: factura.letra ?? '',
    puntoVenta: factura.punto_venta ?? '',
    numeroComprobante: '',
    fechaComprobante: '',
    fechaFiscal: '',
    formaPago: factura.forma_pago,
    ivaAlicuota: aAlicuotaIvaCompra(factura.iva_alicuota),
    tipoCompra: tipoCompraDe(factura), // docs/53: la copia es del mismo tipo que el original
    devuelveMercaderia: Boolean(factura.devuelve_mercaderia), // docs/55
    ajusteRedondeo: '', // docs/71 (D2): el ajuste es propio de cada comprobante, la copia arranca sin
    items: items.length > 0 ? items : [nuevoItemFacturaCompraUI()],
    copiaDe: { id: factura.id, etiqueta: etiquetaComprobanteCompra(factura), anulada: factura.anulada },
  }
}

// En una copia, número y fecha son obligatorios (en una carga nueva el número sigue opcional).
// Devuelve el primer error de cabecera, o null. Lo usan escritorio y celular antes de guardar.
export function errorCabeceraFacturaCompra(v: Pick<ValoresFacturaCompra, 'proveedorId' | 'numeroComprobante' | 'fechaComprobante' | 'copiaDe'>): string | null {
  if (!v.proveedorId) return 'Elegí un proveedor.'
  if (v.copiaDe && !v.numeroComprobante.trim()) return 'Completá el número del comprobante: en una copia es obligatorio.'
  if (!v.fechaComprobante) return 'La fecha del comprobante es obligatoria.'
  return null
}

export type FacturaReciente = Pick<
  FacturaCompraSaldo,
  | 'id'
  | 'proveedor_id'
  | 'tipo_comprobante'
  | 'letra'
  | 'punto_venta'
  | 'numero_comprobante'
  | 'fecha_comprobante'
  | 'total'
  | 'anulada'
>

const LIMITE_FACTURAS_RECIENTES = 20

// Sin %, coma ni paréntesis: rompen el filtro de PostgREST (mismo criterio que armarFiltroBusquedaProducto).
const limpiarBusqueda = (s: string) => s.trim().replace(/[%,()*\\]/g, '')

// Últimas 20 facturas cargadas (por fecha de carga), anuladas incluidas, para el selector de
// "Copiar desde…". Filtro por proveedor exacto y por número (ver el armado del filtro abajo:
// "0001-123" encuentra PV 0001 + número 123, y "QA-1" un número con guion). Sin react-query a propósito:
// Virikyna Inventario no tiene QueryClientProvider y usa este mismo hook.
export function useFacturasRecientes(supabase: SupabaseClient, proveedorId?: string, q?: string) {
  const [facturas, setFacturas] = useState<FacturaReciente[]>([])
  const [cargando, setCargando] = useState(true)
  const [error, setError] = useState<PostgrestError | null>(null)

  useEffect(() => {
    let cancelado = false
    let consulta = supabase
      .from('facturas_compra_saldo')
      .select('id, proveedor_id, tipo_comprobante, letra, punto_venta, numero_comprobante, fecha_comprobante, total, anulada')
      .order('created_at', { ascending: false })
      .limit(LIMITE_FACTURAS_RECIENTES)
    if (proveedorId) consulta = consulta.eq('proveedor_id', proveedorId)

    // El texto entero en el número o en el punto de venta; y si tiene guion, además "PV-número"
    // partido en el primer guion. Las dos cosas a la vez: hay números con guion propio
    // ("QA-00001"), que con solo el corte en el guion no se encontraban.
    const t = limpiarBusqueda(q ?? '')
    if (t) {
      const filtros = [`numero_comprobante.ilike.%${t}%`, `punto_venta.ilike.%${t}%`]
      const guion = t.indexOf('-')
      if (guion >= 0) {
        const pv = t.slice(0, guion).trim()
        const numero = t.slice(guion + 1).trim()
        const partes = [pv && `punto_venta.ilike.%${pv}%`, numero && `numero_comprobante.ilike.%${numero}%`].filter(Boolean)
        if (partes.length > 0) filtros.push(`and(${partes.join(',')})`)
      }
      consulta = consulta.or(filtros.join(','))
    }

    setCargando(true)
    consulta.then(({ data, error: dbError }) => {
      if (cancelado) return
      setError(dbError)
      setFacturas(dbError ? [] : ((data ?? []) as FacturaReciente[]))
      setCargando(false)
    })
    return () => {
      cancelado = true
    }
  }, [supabase, proveedorId, q])

  return { facturas, cargando, error }
}

// Único punto de llamada a `existe_comprobante_compra` (docs/33). Ver useComprobanteDuplicado.
export function existeComprobanteCompra(
  supabase: SupabaseClient,
  c: {
    proveedorId: string
    tipo: TipoComprobanteCompra
    letra: LetraComprobanteCompra | null
    puntoVenta: string | null
    numero: string
  },
) {
  return supabase.rpc('existe_comprobante_compra', {
    p_proveedor_id: c.proveedorId,
    p_tipo: c.tipo,
    p_letra: c.letra,
    p_punto_venta: c.puntoVenta,
    p_numero: c.numero,
  })
}

// Una factura puntual por id, con el nombre del proveedor — para abrir su detalle desde un link
// ("Copia de …" en el formulario o en el Historial), donde solo se tiene el id.
export function useFacturaCompraPorId(supabase: SupabaseClient, id: string) {
  const [estado, setEstado] = useState<{
    factura: FacturaCompraSaldo | null
    proveedorNombre: string
    cargando: boolean
    error: PostgrestError | null
  }>({ factura: null, proveedorNombre: '', cargando: true, error: null })

  useEffect(() => {
    let cancelado = false
    setEstado((e) => ({ ...e, cargando: true, error: null }))
    supabase
      .from('facturas_compra_saldo')
      .select('*')
      .eq('id', id)
      .maybeSingle()
      .then(async ({ data, error }) => {
        const factura = (data ?? null) as FacturaCompraSaldo | null
        let proveedorNombre = ''
        if (factura) {
          const { data: p } = await supabase.from('proveedores').select('razon_social').eq('id', factura.proveedor_id).maybeSingle()
          proveedorNombre = (p as { razon_social: string } | null)?.razon_social ?? ''
        }
        if (!cancelado) setEstado({ factura, proveedorNombre, cargando: false, error })
      })
    return () => {
      cancelado = true
    }
  }, [supabase, id])

  return estado
}

export type EditarFacturaCompraInput = {
  facturaId: string
  tipoComprobante: TipoComprobanteCompra
  numeroComprobante: string | null
  fechaComprobante: string
  formaPago: FormaPagoCompra
  ivaAlicuota: AlicuotaIvaCompra // docs/45
  // docs/79: aplicar la alícuota a todos los ítems aunque sea la de la cabecera (factura "Mixto" →
  // "IVA 21%"). Una alícuota distinta de la cabecera se aplica a todos siempre.
  ivaATodos?: boolean
  ajusteRedondeo: number // docs/71: con signo; mismo bloqueo que la alícuota
}

// Único punto de llamada al RPC `editar_factura_compra` (docs/06_estructura_de_datos.md, RPC 10)
// — exclusivo Virikyna Gestión. Letra y punto de venta quedan sin tocar (el RPC los conserva vía
// COALESCE al no recibirlos); los ítems nunca se editan desde acá — si el error está ahí, se anula
// la factura y se recarga de nuevo. Tipo y alícuota sí (docs/45): el RPC recalcula IVA y total
// sobre el total sin IVA guardado, y lo rechaza si el comprobante tiene pagos o NC aplicados.
export function editarFacturaCompra(supabase: SupabaseClient, input: EditarFacturaCompraInput) {
  return supabase.rpc('editar_factura_compra', {
    p_factura_id: input.facturaId,
    p_tipo_comprobante: input.tipoComprobante,
    p_numero_comprobante: input.numeroComprobante,
    p_fecha_comprobante: input.fechaComprobante,
    p_forma_pago: input.formaPago,
    p_iva_alicuota: input.ivaAlicuota,
    p_ajuste_redondeo: input.ajusteRedondeo,
    ...(input.ivaATodos ? { p_iva_a_todos: true } : {}),
  })
}

// Mismo criterio que editar_factura_compra para bloquear tipo y alícuota: pagos o NC aplicados
// vigentes (total_aplicado sale de esas mismas aplicaciones en la vista).
export function tieneAplicacionesVigentes(factura: Pick<FacturaCompraSaldo, 'total_aplicado'>): boolean {
  return Number(factura.total_aplicado) > 0
}

// Único punto de llamada al RPC `anular_factura_compra` (docs/06_estructura_de_datos.md, RPC 11)
// — exclusivo Virikyna Gestión. Revierte el stock que la carga original había sumado; si la
// factura ya tiene pagos registrados, el RPC rechaza la anulación con su propio mensaje, que se
// muestra tal cual en el cliente (ver friendlyError).
export function anularFacturaCompra(supabase: SupabaseClient, facturaId: string, motivo: string) {
  return supabase.rpc('anular_factura_compra', { p_factura_id: facturaId, p_motivo: motivo })
}

// Único punto de llamada al RPC `vincular_item_factura_compra` (docs/50) — solo admin. Vincula un
// ítem libre de una factura ya cargada a un producto y suma su stock una vez (movimiento atado a
// la factura: anularla también lo revierte). Desde docs/56, si el comprobante es la compra más
// nueva del producto, también le pone costo / proveedor / márgenes como al cargar la factura.
export function vincularItemFacturaCompra(supabase: SupabaseClient, itemId: string, productoId: string) {
  return supabase.rpc('vincular_item_factura_compra', { p_item_id: itemId, p_producto_id: productoId })
}

// Lo que devuelve `vista_previa_vincular_item_factura_compra` (docs/56): cómo queda el producto si
// se le vincula el ítem. aplica = false → solo suma stock (hay una compra posterior, o no cambia nada).
export type VistaPreviaVinculoItem = {
  aplica: boolean
  compra_posterior: Pick<
    FacturaCompraSaldo,
    'fecha_comprobante' | 'tipo_comprobante' | 'letra' | 'punto_venta' | 'numero_comprobante'
  > | null
  pone_costo: boolean
  costo_antes: number | null
  costo_nuevo: number | null
  precio_antes: number
  precio_manual_antes: number | null
  precio_nuevo: number | null
  cambia_proveedor: boolean
  proveedor_nuevo: string
}

// Único punto de llamada a `vista_previa_vincular_item_factura_compra` (docs/56) — solo admin, solo lectura.
export function vistaPreviaVincularItemFacturaCompra(supabase: SupabaseClient, itemId: string, productoId: string) {
  return supabase.rpc('vista_previa_vincular_item_factura_compra', { p_item_id: itemId, p_producto_id: productoId })
}

export type RegistrarPagoProveedorInput = {
  proveedorId: string
  facturaCompraId: string | null // null = pago a cuenta general, sin factura puntual
  monto: number
  formaPago: FormaPagoEgreso
  origen?: OrigenEgreso
  cierreCajaId?: string | null
  // Solo aplican (y son obligatorios) cuando formaPago es 'cheque' o 'echeq' — docs/15_cheques_proveedor.sql.
  chequeNumero?: string | null
  chequeFechaSalida?: string | null // DATE 'YYYY-MM-DD'
  chequeFechaVencimiento?: string | null // DATE 'YYYY-MM-DD'
}

// Único punto de llamada al RPC `registrar_pago_proveedor` — usado tanto desde el detalle de
// una factura puntual como desde el registro de egresos (categoría "Pago a proveedor"). Los
// dos puntos de entrada de la UI ejecutan esta misma función, nunca una copia (docs/04, módulo 6).
export function registrarPagoProveedor(supabase: SupabaseClient, input: RegistrarPagoProveedorInput) {
  return supabase.rpc('registrar_pago_proveedor', {
    p_proveedor_id: input.proveedorId,
    p_factura_compra_id: input.facturaCompraId,
    p_monto: input.monto,
    p_forma_pago: input.formaPago,
    p_origen: input.origen ?? 'turno',
    p_cierre_caja_id: input.cierreCajaId ?? null,
    p_cheque_numero: input.chequeNumero ?? null,
    p_cheque_fecha_salida: input.chequeFechaSalida ?? null,
    p_cheque_fecha_vencimiento: input.chequeFechaVencimiento ?? null,
  })
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Cuenta corriente de proveedores (docs/31): pago con imputación a varios comprobantes + NC
// ─────────────────────────────────────────────────────────────────────────────────────────────

export type RegistrarPagoProveedorV2Input = {
  proveedorId: string
  monto: number // 0 = solo aplicar crédito de notas de crédito (sin egreso)
  formaPago: FormaPagoEgreso
  facturaIds?: string[] // vacío/ausente = las pendientes más viejas primero
  notaCreditoIds?: string[]
  // Obligatorio a propósito: 'turno' = caja de Local (entra en su Cierre), 'general' = Gestión
  // (no entra). Sin default para que ninguna pantalla nueva herede 'turno' sin querer.
  origen: OrigenEgreso
  cierreCajaId?: string | null
  fecha?: string | null // DATE; null = hoy AR (lo resuelve el RPC)
  nota?: string | null
  chequeNumero?: string | null
  chequeFechaSalida?: string | null
  chequeFechaVencimiento?: string | null
  ajusteRedondeo?: number // docs/71: con signo; lo que cancela el pago = monto + ajuste
}

// Único punto de llamada a `registrar_pago_proveedor_v2`.
// docs/71: v2 no tiene ajuste. Con ajuste, el mismo pago de un medio va por v3 (lo mismo que v2
// hace del lado del servidor: un medio con el monto, o ninguno si es 0).
export function registrarPagoProveedorV2(supabase: SupabaseClient, input: RegistrarPagoProveedorV2Input) {
  const cheque = input.monto > 0 && esCheque(input.formaPago)
  if (input.ajusteRedondeo) {
    return supabase.rpc('registrar_pago_proveedor_v3', {
      p_proveedor_id: input.proveedorId,
      p_medios:
        input.monto > 0
          ? [
              {
                medio: input.formaPago,
                monto: Math.round(input.monto * 100) / 100,
                ...(cheque
                  ? {
                      numero: input.chequeNumero?.trim() || null,
                      fecha_salida: input.chequeFechaSalida || null,
                      fecha_pago: input.chequeFechaVencimiento || null,
                      propio: true,
                    }
                  : {}),
              },
            ]
          : [],
      p_factura_ids: input.facturaIds?.length ? input.facturaIds : null,
      p_nota_credito_ids: input.notaCreditoIds?.length ? input.notaCreditoIds : null,
      p_origen: input.origen,
      p_cierre_caja_id: input.cierreCajaId ?? null,
      p_fecha: input.fecha || null,
      p_nota: input.nota?.trim() || null,
      p_monto: input.monto,
      p_ajuste_redondeo: input.ajusteRedondeo,
    })
  }
  return supabase.rpc('registrar_pago_proveedor_v2', {
    p_proveedor_id: input.proveedorId,
    p_monto: input.monto,
    // Con monto 0 no hay egreso ni movimiento: el RPC igual exige una forma de pago (no puede ser
    // cheque), así que la UI oculta el campo y mandamos efectivo.
    p_forma_pago: input.monto > 0 ? input.formaPago : 'efectivo',
    p_factura_ids: input.facturaIds?.length ? input.facturaIds : null,
    p_nota_credito_ids: input.notaCreditoIds?.length ? input.notaCreditoIds : null,
    p_origen: input.origen,
    p_cierre_caja_id: input.cierreCajaId ?? null,
    p_fecha: input.fecha || null,
    p_nota: input.nota?.trim() || null,
    p_cheque_numero: cheque ? input.chequeNumero?.trim() || null : null,
    p_cheque_fecha_salida: cheque ? input.chequeFechaSalida || null : null,
    p_cheque_fecha_vencimiento: cheque ? input.chequeFechaVencimiento || null : null,
  })
}

// Razón social del proveedor de cada pago, para mostrarla en egresos de categoría 'pago_proveedor'
// (egresos no guarda proveedor_id: se llega por egresos.pago_proveedor_id → pagos_proveedor).
// Pagos sin proveedor visible quedan fuera del Map; si la consulta falla, Map vacío.
export async function proveedoresPorPago(
  supabase: SupabaseClient,
  pagoIds: (string | null | undefined)[],
): Promise<Map<string, string>> {
  const ids = Array.from(new Set(pagoIds.filter((id): id is string => Boolean(id))))
  if (ids.length === 0) return new Map()
  const { data } = await supabase.from('pagos_proveedor').select('id, proveedor:proveedores(razon_social)').in('id', ids)
  const filas = (data ?? []) as unknown as { id: string; proveedor: { razon_social: string } | null }[]
  return new Map(filas.filter((p) => p.proveedor).map((p) => [p.id, p.proveedor!.razon_social]))
}

// Validaciones de formulario de un pago a proveedor — las mismas en el modal de pago de una
// factura y en el de la cuenta corriente. El RPC vuelve a validar todo; esto evita el viaje.
export function validarPagoProveedor(input: {
  monto: number
  formaPago: FormaPagoEgreso
  permiteMontoCero: boolean // true si hay NC elegidas (pago solo con crédito)
  chequeNumero: string
  chequeFechaSalida: string
  chequeFechaVencimiento: string
}): string | null {
  if (!Number.isFinite(input.monto) || input.monto < 0) return 'Ingresá un monto válido.'
  if (input.monto === 0 && !input.permiteMontoCero) return 'Ingresá un monto mayor a cero.'
  if (input.monto > 0 && esCheque(input.formaPago)) {
    if (!input.chequeNumero.trim()) return 'Ingresá el número de cheque.'
    if (!input.chequeFechaSalida) return 'Ingresá la fecha de salida del cheque.'
    if (!input.chequeFechaVencimiento) return 'Ingresá la fecha de vencimiento del cheque.'
  }
  return null
}

// Error de escritura con el status HTTP, para que la pantalla distinga "sin conexión" de un
// error de negocio (mensajeErrorGuardado).
export class ErrorRegistrarPago extends Error {
  constructor(
    public causa: PostgrestError,
    public status: number,
  ) {
    super(causa.message)
  }
}

export const proveedorQueryKeys = {
  proveedor: (id: string) => ['proveedor', id] as const,
  comprobantes: (id: string) => ['proveedor', id, 'comprobantes'] as const,
  pagos: (id: string) => ['proveedor', id, 'pagos'] as const,
  saldos: ['proveedores-saldo'] as const,
}

// Todo lo que cambia cuando se paga, se edita o se anula un comprobante de un proveedor.
export function invalidarCuentaProveedor(queryClient: QueryClient, proveedorId: string) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: proveedorQueryKeys.proveedor(proveedorId) }),
    queryClient.invalidateQueries({ queryKey: proveedorQueryKeys.comprobantes(proveedorId) }),
    queryClient.invalidateQueries({ queryKey: proveedorQueryKeys.pagos(proveedorId) }),
    queryClient.invalidateQueries({ queryKey: proveedorQueryKeys.saldos }),
  ])
}

export function useProveedoresSaldo(supabase: SupabaseClient) {
  return useQuery({
    queryKey: proveedorQueryKeys.saldos,
    queryFn: async () => {
      const { data, error } = await supabase.from('proveedores_saldo').select('*').order('razon_social')
      if (error) throw error
      return (data ?? []) as ProveedorSaldo[]
    },
  })
}

export function useProveedor(supabase: SupabaseClient, proveedorId: string) {
  return useQuery({
    queryKey: proveedorQueryKeys.proveedor(proveedorId),
    queryFn: async () => {
      const { data, error } = await supabase.from('proveedores_saldo').select('*').eq('id', proveedorId).maybeSingle()
      if (error) throw error
      return data as ProveedorSaldo | null
    },
  })
}

// Todos los comprobantes del proveedor (con saldo, aplicado, crédito y estado de la vista). Los
// filtros de la pantalla son del lado del cliente: un proveedor tiene decenas, no miles.
export function useComprobantesProveedor(supabase: SupabaseClient, proveedorId: string) {
  return useQuery({
    queryKey: proveedorQueryKeys.comprobantes(proveedorId),
    queryFn: async () => {
      const { data, error } = await supabase
        .from('facturas_compra_saldo')
        .select('*')
        .eq('proveedor_id', proveedorId)
        .order('fecha_comprobante', { ascending: false })
        .order('created_at', { ascending: false })
      if (error) throw error
      return (data ?? []) as FacturaCompraSaldo[]
    },
  })
}

export type AplicacionDePago = Pick<
  PagoProveedorAplicacion,
  'id' | 'factura_compra_id' | 'monto' | 'pago_proveedor_id' | 'nota_credito_id' | 'revertida_at'
>

export type PagoProveedorConDetalle = PagoProveedor & {
  usuario_nombre: string | null
  aplicaciones: AplicacionDePago[] // todas las de la operación (plata y NC), vigentes o revertidas
  revertido: boolean // existe una fila de reversión que apunta a este pago
  origen: OrigenEgreso | null // de qué caja salió (su egreso); null = solo crédito de NC, sin egreso
  medios: MedioDePago[] // docs/65, en orden; vacío = solo crédito de NC
}

export function usePagosProveedor(supabase: SupabaseClient, proveedorId: string) {
  return useQuery({
    queryKey: proveedorQueryKeys.pagos(proveedorId),
    queryFn: async (): Promise<PagoProveedorConDetalle[]> => {
      const { data, error } = await supabase
        .from('pagos_proveedor')
        .select(
          `*, aplicaciones:pagos_proveedor_aplicaciones!pagos_proveedor_aplicaciones_operacion_id_fkey(id, factura_compra_id, monto, pago_proveedor_id, nota_credito_id, revertida_at), egresos!egresos_pago_proveedor_id_fkey(origen), ${SELECT_MEDIOS_PAGO}`,
        )
        .eq('proveedor_id', proveedorId)
        .order('fecha', { ascending: false })
        .order('created_at', { ascending: false })
      if (error) throw error

      const pagos = (data ?? []) as (PagoProveedor & {
        aplicaciones: AplicacionDePago[] | null
        egresos: { origen: OrigenEgreso }[] | null
        medios: MedioDePago[] | null
      })[]
      const revertidos = new Set(pagos.map((p) => p.revierte_pago_proveedor_id).filter(Boolean))
      const nombres = await nombresPorId(
        supabase,
        pagos.map((p) => p.usuario_id),
      )
      return pagos.map(({ egresos, ...p }) => ({
        ...p,
        origen: egresos?.[0]?.origen ?? null,
        aplicaciones: p.aplicaciones ?? [],
        medios: ordenarMedios(p.medios),
        usuario_nombre: nombres.get(p.usuario_id) ?? null,
        revertido: revertidos.has(p.id),
      }))
    },
  })
}

// Mutation del pago: si falla, tira ErrorRegistrarPago (con status) y no invalida nada. Si sale
// bien, invalida las 4 claves del proveedor — la lista, la cabecera, los comprobantes y los pagos.
export function useRegistrarPagoProveedorV2(supabase: SupabaseClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: RegistrarPagoProveedorV2Input) => {
      const { data, error, status } = await registrarPagoProveedorV2(supabase, input)
      if (error) throw new ErrorRegistrarPago(error, status)
      return data as RegistrarPagoProveedorV2Resultado
    },
    onSuccess: (_data, input) => invalidarCuentaProveedor(queryClient, input.proveedorId),
  })
}

// Pago con varios medios (docs/65) — solo Gestión. Total = suma de los medios; el RPC lo vuelve a
// verificar contra `monto`. Sin medios y con NC = aplicar solo crédito.
export type RegistrarPagoProveedorV3Input = {
  proveedorId: string
  monto: number
  medios: MedioPagoForm[]
  facturaIds?: string[]
  notaCreditoIds?: string[]
  origen: OrigenEgreso
  fecha?: string | null
  nota?: string | null
  ajusteRedondeo?: number // docs/71: con signo; sin medios y > 0 = ajuste solo
}

// Único punto de llamada a `registrar_pago_proveedor_v3`.
export function registrarPagoProveedorV3(supabase: SupabaseClient, input: RegistrarPagoProveedorV3Input) {
  return supabase.rpc('registrar_pago_proveedor_v3', {
    p_proveedor_id: input.proveedorId,
    p_medios: payloadMedios(input.medios),
    p_factura_ids: input.facturaIds?.length ? input.facturaIds : null,
    p_nota_credito_ids: input.notaCreditoIds?.length ? input.notaCreditoIds : null,
    p_origen: input.origen,
    p_cierre_caja_id: null,
    p_fecha: input.fecha || null,
    p_nota: input.nota?.trim() || null,
    p_monto: input.monto,
    ...(input.ajusteRedondeo ? { p_ajuste_redondeo: input.ajusteRedondeo } : {}),
  })
}

// Igual que useRegistrarPagoProveedorV2: tira ErrorRegistrarPago y, si sale bien, invalida la cuenta
// del proveedor y la cartera de cheques.
export function useRegistrarPagoProveedorV3(supabase: SupabaseClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: RegistrarPagoProveedorV3Input) => {
      const { data, error, status } = await registrarPagoProveedorV3(supabase, input)
      if (error) throw new ErrorRegistrarPago(error, status)
      return data as RegistrarPagoProveedorV2Resultado & { medios: string[] }
    },
    onSuccess: (_data, input) =>
      Promise.all([invalidarCuentaProveedor(queryClient, input.proveedorId), queryClient.invalidateQueries({ queryKey: ['cheques-emitidos'] })]),
  })
}

export type RegistrarEgresoGeneralInput = {
  categoria: CategoriaEgreso
  monto: number
  descripcion: string
  formaPago: FormaPagoEgreso
  origen?: OrigenEgreso
  cierreCajaId?: string | null
  fecha?: string // DATE 'YYYY-MM-DD' — fecha real del egreso, editable desde el módulo Egresos.
  // Sin especificar, hoy: el egreso de turno del cajero (Virikyna Local) nunca la manda.
  cuentaId?: string | null // docs/77: transferencia desde Gestión (Mercado Pago o Galicia)
}

// Único punto de llamada al RPC `registrar_egreso_general` — gasto sin proveedor (sueldo,
// servicio, otro). Misma función tanto para el egreso de turno del cajero (origen='turno')
// como para el egreso general de Caja Gestión (origen='general'); nunca para pago a proveedor,
// que va por `registrarPagoProveedor` (docs/06_estructura_de_datos.md, RPC 5.1).
export function registrarEgresoGeneral(supabase: SupabaseClient, input: RegistrarEgresoGeneralInput) {
  return supabase.rpc('registrar_egreso_general', {
    p_categoria: input.categoria,
    p_monto: input.monto,
    p_descripcion: input.descripcion,
    p_forma_pago: input.formaPago,
    p_origen: input.origen ?? 'general',
    p_cierre_caja_id: input.cierreCajaId ?? null,
    p_fecha: input.fecha ?? fechaHoyISO(),
    // docs/77: solo si se eligió (Local no la manda y la base usa la cuenta de siempre).
    ...(input.formaPago === 'transferencia' && input.cuentaId ? { p_cuenta_id: input.cuentaId } : {}),
  })
}

// docs/79: aplica los cambios de una fila. Al vincular OTRO producto, la fila toma el IVA según el
// producto (uno que no lleva IVA en la venta, ej. libros, arranca exento; ver alicuotaParaProducto).
// Volver a elegir el mismo (ej. tras editarlo) no pisa el IVA que la fila ya tiene.
export function aplicarCambiosItemFacturaCompra(
  item: ItemFacturaCompraUI,
  cambios: Partial<ItemFacturaCompraUI>,
  ivaComprobante: AlicuotaIvaCompra,
): ItemFacturaCompraUI {
  const sig = { ...item, ...cambios }
  if (cambios.productoId && cambios.productoId !== item.productoId && cambios.productoPrecio && cambios.ivaAlicuota === undefined) {
    sig.ivaAlicuota = alicuotaParaProducto(cambios.productoPrecio.iva_porcentaje, ivaComprobante)
  }
  return sig
}

// Buscador del listado de facturas de compra: por proveedor o por número de comprobante. Sin
// acentos ni mayúsculas; en el número no cuentan guiones, espacios ni puntos: "123" encuentra el
// 00000123 y "0001-00000123" encuentra punto de venta 0001 + número 00000123.
const soloAlfanumerico = (t: string) => textoParaBuscar(t).replace(/[^a-z0-9ñ]/g, '')

export function filtrarFacturasCompra<
  T extends Pick<FacturaCompraSaldo, 'punto_venta' | 'numero_comprobante'> & { proveedor?: { razon_social: string } | null },
>(facturas: T[], busqueda: string): T[] {
  const q = textoParaBuscar(busqueda)
  if (!q) return facturas
  const qNum = soloAlfanumerico(busqueda)
  return facturas.filter((f) => {
    if (textoParaBuscar(f.proveedor?.razon_social).includes(q)) return true
    if (!qNum) return false
    const numero = soloAlfanumerico(f.numero_comprobante ?? '')
    const completo = soloAlfanumerico(`${f.punto_venta ?? ''}${f.numero_comprobante ?? ''}`)
    return numero.includes(qNum) || completo.includes(qNum)
  })
}
