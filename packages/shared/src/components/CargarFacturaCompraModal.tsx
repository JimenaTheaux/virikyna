import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import type {
  FacturaCompraSaldo,
  FormaPagoCompra,
  LetraComprobanteCompra,
  OrigenEgreso,
  Proveedor,
  TipoComprobanteCompra,
  TipoCompra,
} from '../../types/database'
import {
  alicuotaComunItems,
  alicuotaDefault,
  aplicarCambiosItemFacturaCompra,
  cargarFacturaCompra,
  cargarFacturaCompraContado,
  calcularTotalesFacturaCompra,
  errorCabeceraFacturaCompra,
  etiquetaAlicuotaIva,
  hayCajaAbierta,
  hayItemsCargadosFacturaCompra,
  integrarMarcaEnItemsLibres,
  itemsLibresFacturaCompra,
  itemsValidosFacturaCompra,
  mensajeItemsLibresFacturaCompra,
  mensajeSinItemsFacturaCompra,
  mensajeConfirmacionContado,
  mensajeContadoGuardado,
  MENSAJE_SIN_CAJA_CONTADO,
  pagaDeContado,
  CAJA_ORIGEN_LABEL,
  accionStockFacturaCompra,
  puedeDevolverMercaderia,
  nuevoItemFacturaCompraUI,
  OPCIONES_TIPO_COMPRA,
  problemasItemsFacturaCompra,
  TIPO_COMPRA_LABEL,
  TIPO_COMPROBANTE_COMPRA_LABEL,
  TIPOS_COMPROBANTE_COMPRA,
  valoresFacturaCompraVacios,
  AJUSTE_REDONDEO_LABEL,
  type AlicuotaIvaCompra,
  type CargarFacturaCompraContadoResultado,
  type ItemFacturaCompraUI,
  type OrigenCopiaFactura,
  type ValoresFacturaCompra,
} from '../../lib/facturasCompra'
import { useComprobanteDuplicado, useCopiaFacturaCompra } from '../../lib/useCopiaFacturaCompra'
import { useBorrador, type BorradorConNombres, type BorradorFila, type SistemaApp } from '../../lib/borradores'
import {
  cambiosProductosFactura,
  payloadBorradorFactura,
  restaurarBorradorFactura,
  resumenBorradorFactura,
  type PayloadBorradorFactura,
} from '../../lib/borradorFactura'
import { esBorradorInexistente } from '../../lib/facturasCompra'
import { AvisoCambios, AvisosBorrador, IndicadorBorrador } from './Borradores'
import { useAliasDocumento, useAlRestaurar, useDocumento } from './documentos/contexto'
import { obtenerACuentaProveedor } from '../../lib/pagosACuenta'
import { formatCurrency } from '../../lib/format'
import { cambiosPrecioFactura } from '../../lib/precios'
import { mensajeErrorGuardado } from '../../lib/supabaseErrors'
import { BotonCerrarModal, Modal } from './Modal'
import { ConfirmDialog } from './ConfirmDialog'
import { Field, ErrorText, inputClass, selectClass } from './FormField'
import { MONTO_INVALIDO, MontoInput } from './MontoInput'
import { EstadoBadge } from './EstadoBadge'
import { ItemFacturaRow, type CrearProductoRender, type EditarProductoRender } from './ItemFacturaRow'
import { useEnterComoTab } from '../../lib/useEnterComoTab'
import { AvisoComprobanteDuplicado } from './AvisosCopiaFactura'
import { SelectorFacturaCopiaModal } from './SelectorFacturaCopiaModal'
import { ObservacionesProveedor } from './ObservacionesProveedor'
import { SelectorAlicuotaIva } from './SelectorAlicuotaIva'
import { ControlSegmentado } from './ControlSegmentado'
import { AplicarACuentaModal } from './AplicarACuentaModal'

// Etiquetas compartidas (TIPO_COMPROBANTE_COMPRA_LABEL); acá se aclara cuáles no son fiscales.
// Presupuesto (docs/31) se carga igual que un remito: suma stock y deuda, y actualiza costo.
const SIN_RESPALDO_FISCAL: TipoComprobanteCompra[] = ['cupon', 'presupuesto']
const TIPOS: { value: TipoComprobanteCompra; label: string }[] = TIPOS_COMPROBANTE_COMPRA.map((t) => ({
  value: t,
  label: SIN_RESPALDO_FISCAL.includes(t) ? `${TIPO_COMPROBANTE_COMPRA_LABEL[t]} (no facturado)` : TIPO_COMPROBANTE_COMPRA_LABEL[t],
}))

const LETRAS: LetraComprobanteCompra[] = ['A', 'B', 'R', 'X']

const COLUMNAS_ITEMS = [
  { label: 'Cód. barras', align: 'left', width: '15%' },
  { label: 'Producto', align: 'left', width: '19%' },
  { label: 'Marca', align: 'left', width: '13%' },
  { label: 'Cant.', align: 'right', width: '7%' },
  { label: 'P. unitario', align: 'right', width: '10%' },
  { label: 'Desc. %', align: 'right', width: '6%' },
  { label: 'IVA', align: 'left', width: '8%' }, // docs/79
  { label: 'Depósito', align: 'left', width: '9%' },
  { label: 'Subtotal', align: 'right', width: '9%' },
  { label: '', align: 'center', width: '4%' },
] as const

// Servicios (docs/53): sin código, producto, marca ni cantidad. Mismas columnas de importe,
// descuento, depósito y subtotal que artículos, para que el pie de totales se lea igual.
const COLUMNAS_SERVICIOS = [
  { label: 'Descripción', align: 'left', width: '47%' },
  { label: 'Importe s/IVA', align: 'right', width: '12%' },
  { label: 'Desc. %', align: 'right', width: '7%' },
  { label: 'IVA', align: 'left', width: '8%' }, // docs/79
  { label: 'Depósito', align: 'left', width: '11%' },
  { label: 'Subtotal', align: 'right', width: '11%' },
  { label: '', align: 'center', width: '4%' },
] as const

type Props = {
  supabase: SupabaseClient
  // Formulario de producto de cada app, para "+ Crear producto nuevo" desde un ítem.
  crearProducto: CrearProductoRender
  // Formulario de producto en edición, para "✎ Editar producto" de un ítem ya vinculado.
  editarProducto?: EditarProductoRender
  onClose: () => void
  onSaved: () => void
  // Copia (docs/33). Con solo `copiadaDeId` el modal carga la factura él mismo (el mismo camino que
  // "Copiar desde…"); `valoresIniciales` es para quien ya la tiene armada (facturaACopia).
  valoresIniciales?: ValoresFacturaCompra
  copiadaDeId?: string
  // Link "Copia de Factura A 0001-123": cada app abre su propio detalle de factura. Sin esta prop
  // el origen se muestra como texto.
  onVerOriginal?: (facturaId: string) => void
  // docs/52: después de guardar, si el proveedor tiene pagos a cuenta, ofrecer aplicarlos a este
  // comprobante (confirmar o "Ahora no"; nunca automático). Cada app lo habilita.
  ofrecerAplicarACuenta?: boolean
  // Borradores (docs/54): desde qué app se carga, y el borrador a retomar si se abre desde la lista.
  sistema: SistemaApp
  borrador?: BorradorConNombres<PayloadBorradorFactura>
  // Pago de contado al guardar (docs/57): de qué caja sale la plata y quién la paga (el logueado),
  // para el diálogo de confirmación. Con `onRegistrado` (Local: toast) el aviso final lo muestra la
  // app; sin él, el modal muestra el aviso antes de cerrar (Gestión).
  pagoContado: { origen: OrigenEgreso; usuarioNombre: string; onRegistrado?: (texto: string) => void }
  // Abierta como documento de la bandeja (docs/73): se puede minimizar y seguir después.
  minimizable?: boolean
}

// Carga de factura de compra de escritorio, compartida por Virikyna Local y Virikyna Gestión (una
// sola copia — antes cada app tenía la suya y Gestión quedó con la versión vieja de tarjetas).
// Misma lógica de negocio (lib/facturasCompra.ts) y mismo RPC atómico `cargar_factura_compra` que
// Virikyna Inventario (celular), solo cambia la UI: acá va en un modal tipo planilla (una fila por
// ítem, editable celda por celda), con totales y botones en el footer fijo del Modal, y la
// búsqueda de producto por ítem es por tipeo/lector en vez de cámara (ver ItemFacturaRow).
// También sirve para copiar una factura ya cargada (docs/33): la lógica de la copia, el selector y
// el aviso de comprobante repetido viven en lib/useCopiaFacturaCompra.ts, compartida con Inventario.
export function CargarFacturaCompraModal({
  supabase,
  crearProducto,
  editarProducto,
  onClose,
  onSaved,
  valoresIniciales,
  copiadaDeId,
  onVerOriginal,
  ofrecerAplicarACuenta = false,
  sistema,
  borrador: borradorInicial,
  pagoContado,
  minimizable,
}: Props) {
  const inicial = valoresIniciales ?? valoresFacturaCompraVacios()
  // Abierto con solo el id: hasta que llega la factura no se muestra un formulario vacío. Lo
  // mismo al retomar un borrador, hasta re-leer productos y proveedor.
  const [esperandoCopia, setEsperandoCopia] = useState(Boolean((copiadaDeId && !valoresIniciales) || borradorInicial))

  const [proveedores, setProveedores] = useState<Proveedor[]>([])
  const [proveedorId, setProveedorId] = useState(inicial.proveedorId)
  const [tipoComprobante, setTipoComprobante] = useState<TipoComprobanteCompra>(inicial.tipoComprobante)
  const [letra, setLetra] = useState<LetraComprobanteCompra | ''>(inicial.letra)
  const [puntoVenta, setPuntoVenta] = useState(inicial.puntoVenta)
  const [numeroComprobante, setNumeroComprobante] = useState(inicial.numeroComprobante)
  const [fechaComprobante, setFechaComprobante] = useState(esperandoCopia ? '' : inicial.fechaComprobante)
  const [fechaFiscal, setFechaFiscal] = useState(inicial.fechaFiscal)
  const [mostrarFechaFiscal, setMostrarFechaFiscal] = useState(Boolean(inicial.fechaFiscal))
  const [formaPago, setFormaPago] = useState<FormaPagoCompra>(inicial.formaPago)
  const [ivaAlicuota, setIvaAlicuota] = useState<AlicuotaIvaCompra>(inicial.ivaAlicuota)
  const [tipoCompra, setTipoCompra] = useState<TipoCompra>(inicial.tipoCompra)
  // docs/55: solo en NC de artículos; sin marcar, la NC no toca el stock.
  const [devuelveMercaderia, setDevuelveMercaderia] = useState(inicial.devuelveMercaderia)
  // docs/71: ajuste por redondeo con signo, fuera del IVA ('' = sin ajuste).
  const [ajusteRedondeo, setAjusteRedondeo] = useState(inicial.ajusteRedondeo)
  const [items, setItems] = useState<ItemFacturaCompraUI[]>(inicial.items)
  const [copiaDe, setCopiaDe] = useState<OrigenCopiaFactura | null>(inicial.copiaDe)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [dirty, setDirty] = useState(false)
  // Borrador (docs/54): retomado de la lista (o recargado tras un conflicto), lo que cambió desde
  // que se guardó, y la confirmación de "Guardar igual" si el borrador ya no existe.
  const [retomado, setRetomado] = useState(false)
  const [avisosRestauracion, setAvisosRestauracion] = useState<string[]>([])
  // Lo que cambió en el inventario mientras estuvo minimizada en la bandeja (docs/73).
  const [avisosMinimizada, setAvisosMinimizada] = useState<string[]>([])
  const [confirmSinBorrador, setConfirmSinBorrador] = useState(false)
  const [verificarDuplicado, setVerificarDuplicado] = useState(0)
  // Cambio de artículos ↔ servicios pedido con ítems cargados: se confirma porque los limpia.
  const [tipoCompraPendiente, setTipoCompraPendiente] = useState<TipoCompra | null>(null)
  const [confirmLibres, setConfirmLibres] = useState(false)
  // docs/57: confirmación del pago antes de grabar, y el aviso final cuando lo muestra el modal.
  const [confirmContado, setConfirmContado] = useState(false)
  const [contadoGuardado, setContadoGuardado] = useState<string | null>(null)
  const [selectorAbierto, setSelectorAbierto] = useState(false)
  // Factura ya guardada + lo que el proveedor tiene a cuenta: se ofrece aplicarlo (docs/52).
  const [ofertaACuenta, setOfertaACuenta] = useState<{ factura: FacturaCompraSaldo; aCuenta: number } | null>(null)
  // Ítems marcados por la última validación de "Guardar factura"; se desmarcan al editarlos.
  const [itemsConError, setItemsConError] = useState<Set<string>>(new Set())
  // Fila que tiene que tomar el foco en "Cód. barras"; `n` cambia en cada pedido para que se pueda
  // volver a enfocar la misma fila.
  const [foco, setFoco] = useState<{ key: string; n: number } | null>(null)
  // En una copia lo que falta es lo propio de la factura nueva: el foco arranca en "Número".
  const numeroRef = useRef<HTMLInputElement>(null)
  const [focoNumero, setFocoNumero] = useState(inicial.copiaDe ? 1 : 0)
  // Ids propios: con dos facturas abiertas en la bandeja (docs/73), "Guardar factura" de una no
  // tiene que enviar el formulario de la otra (ni la etiqueta enfocar el campo de la otra).
  const idFormulario = useId()
  const idAjuste = useId()

  function aplicarValores(v: ValoresFacturaCompra) {
    setProveedorId(v.proveedorId)
    setTipoComprobante(v.tipoComprobante)
    setLetra(v.letra)
    setPuntoVenta(v.puntoVenta)
    setNumeroComprobante(v.numeroComprobante)
    setFechaComprobante(v.fechaComprobante)
    setFechaFiscal(v.fechaFiscal)
    setMostrarFechaFiscal(Boolean(v.fechaFiscal))
    setFormaPago(v.formaPago)
    setIvaAlicuota(v.ivaAlicuota)
    setTipoCompra(v.tipoCompra)
    setDevuelveMercaderia(v.devuelveMercaderia)
    setAjusteRedondeo(v.ajusteRedondeo ?? '')
    setItems(v.items)
    setCopiaDe(v.copiaDe)
    setItemsConError(new Set())
    setError(null)
    // Recién copiada no hay nada tipeado que perder: cerrar no pide confirmación.
    setDirty(false)
    setEsperandoCopia(false)
    if (v.copiaDe) setFocoNumero((n) => n + 1)
  }

  const copia = useCopiaFacturaCompra({ supabase, tieneDatos: dirty || copiaDe !== null, onAplicar: aplicarValores })
  const duplicado = useComprobanteDuplicado(supabase, { proveedorId, tipoComprobante, letra, puntoVenta, numeroComprobante })

  useEffect(() => {
    if (copiadaDeId && !valoresIniciales) copia.pedirCopia(copiadaDeId, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Si la precarga falla, se muestra el error sobre un formulario vacío (se puede cargar igual).
  useEffect(() => {
    if (copia.error && esperandoCopia) {
      setEsperandoCopia(false)
      setFechaComprobante(valoresFacturaCompraVacios().fechaComprobante)
    }
  }, [copia.error, esperandoCopia])

  useEffect(() => {
    if (focoNumero) numeroRef.current?.focus()
  }, [focoNumero])

  // ── Borrador (docs/54) ──
  const valoresActuales: ValoresFacturaCompra = {
    proveedorId,
    tipoComprobante,
    letra,
    puntoVenta,
    numeroComprobante,
    fechaComprobante,
    fechaFiscal,
    formaPago,
    ivaAlicuota,
    tipoCompra,
    devuelveMercaderia,
    ajusteRedondeo,
    items,
    copiaDe,
  }
  // Primer dato real: proveedor, número o un ítem empezado. Cambiar solo la fecha no cuenta.
  const hayDatoReal = Boolean(proveedorId) || numeroComprobante.trim() !== '' || hayItemsCargadosFacturaCompra(items)
  const borrador = useBorrador({
    supabase,
    sistema,
    tipo: 'factura_compra',
    payload: payloadBorradorFactura(valoresActuales),
    resumen: resumenBorradorFactura(
      valoresActuales,
      proveedores.find((p) => p.id === proveedorId)?.razon_social ?? '',
      calcularTotalesFacturaCompra(items, ivaAlicuota, ajusteRedondeo).total,
    ),
    // Autoguardado desde que el usuario carga algo real (una copia recién aplicada no cuenta), o
    // siempre en un borrador retomado (no se vuelve a subir si no cambia nada).
    activo: (dirty && hayDatoReal) || retomado,
  })
  // Con algo que perder, cerrar pregunta "Guardar borrador / Descartar / Seguir editando".
  const cambiosSinGuardar = dirty && (hayDatoReal || retomado)

  // ── Bandeja de documentos (docs/73) ──
  // "Seguir editando" del mismo borrador en la lista trae esta factura al frente: no la duplica.
  useAliasDocumento(minimizable ? `factura_compra:borrador:${borrador.id}` : null)
  // Al volver de minimizada: se conserva lo cargado; se avisa qué cambió en el inventario y se
  // vuelve a mirar si el comprobante se cargó mientras tanto.
  useAlRestaurar(() => {
    setVerificarDuplicado((n) => n + 1)
    void cambiosProductosFactura(supabase, items).then(setAvisosMinimizada)
  })
  const proveedorNombre = proveedores.find((p) => p.id === proveedorId)?.razon_social ?? ''
  const cantidadItems = items.filter((it) => it.descripcion.trim()).length
  const etiquetaBandeja = [
    tipoComprobante === 'nota_credito' ? 'NC' : 'Factura',
    proveedorNombre || 'Sin proveedor',
    `${cantidadItems} ${cantidadItems === 1 ? 'ítem' : 'ítems'}`,
  ].join(' · ')
  // Ya guardada (aviso de contado u oferta de aplicar a cuenta): la ✕ del chip termina como un
  // guardado normal, así el listado se actualiza.
  const doc = useDocumento()
  const onSavedRef = useRef(onSaved)
  onSavedRef.current = onSaved
  const postGuardado = Boolean(contadoGuardado || ofertaACuenta)
  const registrarCierreDoc = minimizable ? doc?.registrarCierre : undefined
  useEffect(() => {
    if (!registrarCierreDoc || !postGuardado) return
    registrarCierreDoc(() => onSavedRef.current())
    return () => registrarCierreDoc(null)
  }, [registrarCierreDoc, postGuardado])

  async function abrirBorrador(fila: BorradorFila<unknown>) {
    const { valores, avisos } = await restaurarBorradorFactura(supabase, fila.payload as PayloadBorradorFactura)
    aplicarValores(valores)
    setAvisosRestauracion(avisos)
    setRetomado(true)
    borrador.retomar(fila, payloadBorradorFactura(valores))
    setVerificarDuplicado((n) => n + 1)
  }

  useEffect(() => {
    if (!borradorInicial) return
    abrirBorrador(borradorInicial).catch(() => {
      setEsperandoCopia(false)
      setError('No se pudo abrir el borrador. Revisá la conexión y volvé a intentar.')
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Después de restaurar, el comprobante puede haberse cargado mientras el borrador esperaba.
  useEffect(() => {
    if (verificarDuplicado) void duplicado.verificar()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [verificarDuplicado])

  async function recargarBorrador() {
    const fila = await borrador.leerDelServidor()
    if (fila) await abrirBorrador(fila)
  }

  useEffect(() => {
    supabase
      .from('proveedores')
      .select('*')
      .order('razon_social')
      .then(({ data }) => setProveedores((data ?? []) as Proveedor[]))
  }, [])

  // Los ítems también cambian sin evento `change` (producto elegido con clic, código de la cámara,
  // Enter del lector, agregar/quitar fila): marcan dirty a mano, onChangeCapture no los ve.
  function actualizarItem(key: string, cambios: Partial<ItemFacturaCompraUI>) {
    setDirty(true)
    setItemsConError((prev) => {
      if (!prev.has(key)) return prev
      const sig = new Set(prev)
      sig.delete(key)
      return sig
    })
    setItems((prev) => prev.map((it) => (it.key === key ? aplicarCambiosItemFacturaCompra(it, cambios, ivaAlicuota) : it)))
  }

  // docs/79: el IVA del comprobante (selector del pie o cambio de tipo) se aplica a TODAS las filas.
  function aplicarIvaATodas(a: AlicuotaIvaCompra) {
    setIvaAlicuota(a)
    setItems((prev) => prev.map((it) => ({ ...it, ivaAlicuota: a })))
  }

  function agregarItem() {
    const nuevo = nuevoItemFacturaCompraUI(ivaAlicuota)
    setDirty(true)
    setItems((prev) => [...prev, nuevo])
    setFoco((prev) => ({ key: nuevo.key, n: (prev?.n ?? 0) + 1 }))
  }

  // Enter = Tab (como en los pagos). En el último campo del último ítem agrega otro, en vez de ir a
  // "Guardar factura": un segundo Enter no tiene que guardar una factura a medio cargar.
  const enterComoTab = useEnterComoTab(agregarItem)

  // Enter del lector en una fila que ya encontró su producto: sigue en la fila de abajo, o crea
  // una nueva si era la última — para escanear varios ítems seguidos sin tocar el mouse.
  function avanzarDesde(key: string) {
    const i = items.findIndex((it) => it.key === key)
    const siguiente = items[i + 1]
    if (siguiente) setFoco((prev) => ({ key: siguiente.key, n: (prev?.n ?? 0) + 1 }))
    else agregarItem()
  }

  function eliminarItem(key: string) {
    setDirty(true)
    setItems((prev) => prev.filter((it) => it.key !== key))
  }

  const {
    subtotalSinIva: subtotalPreview,
    descuento: descuentoPreview,
    netoGravado: netoGravadoPreview,
    netoExento: netoExentoPreview,
    iva: ivaPreview,
    ajuste: ajustePreview,
    total: totalPreview,
    saldoPendiente: saldoPendientePreview,
  } = calcularTotalesFacturaCompra(items, ivaAlicuota, ajusteRedondeo)
  // docs/79: null = filas con IVA distinto ("Mixto"); con eso el pie muestra el desglose.
  const ivaComun = alicuotaComunItems(items, ivaAlicuota)
  const cambiosPrecio = cambiosPrecioFactura(items, tipoComprobante, proveedorId, proveedores)
  // docs/55: 'suma' (factura, remito…), 'resta' (NC con devolución) o null (servicios, NC sin devolución).
  const accionStock = accionStockFacturaCompra({ tipoComprobante, tipoCompra, devuelveMercaderia })

  // Cambiar el tipo vuelve la alícuota al default del tipo nuevo (docs/45); después se cambia a mano.
  function cambiarTipo(tipo: TipoComprobanteCompra) {
    setTipoComprobante(tipo)
    aplicarIvaATodas(alicuotaDefault(tipo)) // docs/79: a todas las filas
    if (tipo !== 'nota_credito') setDevuelveMercaderia(false)
    // docs/57: una NC no se paga de contado.
    if (tipo === 'nota_credito') setFormaPago('cuenta_corriente')
  }

  // Artículos ↔ servicios (docs/53): los ítems de uno no sirven en el otro, se arranca con una fila
  // en blanco. Con algo cargado, antes se confirma (tipoCompraPendiente).
  function pedirTipoCompra(tipo: TipoCompra) {
    if (tipo === tipoCompra) return
    if (hayItemsCargadosFacturaCompra(items)) setTipoCompraPendiente(tipo)
    else aplicarTipoCompra(tipo)
  }

  function aplicarTipoCompra(tipo: TipoCompra) {
    const fila = nuevoItemFacturaCompraUI(ivaAlicuota)
    setTipoCompraPendiente(null)
    setTipoCompra(tipo)
    if (tipo === 'servicios') setDevuelveMercaderia(false)
    setItems([fila])
    setItemsConError(new Set())
    setError(null)
    setDirty(true)
    setFoco((prev) => ({ key: fila.key, n: (prev?.n ?? 0) + 1 }))
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError(null)

    const errorCabecera = errorCabeceraFacturaCompra({ proveedorId, numeroComprobante, fechaComprobante, copiaDe })
    if (errorCabecera) {
      setError(errorCabecera)
      if (copiaDe && !numeroComprobante.trim()) numeroRef.current?.focus()
      return
    }
    // Un ítem empezado pero incompleto se descartaba en silencio al guardar: ahora bloquea, se
    // marca en rojo y se lleva la vista hasta el primero. Incluye un producto inactivo copiado
    // sin confirmar (docs/33).
    const problemas = problemasItemsFacturaCompra(items, tipoCompra)
    setItemsConError(new Set(problemas.map((p) => p.key)))
    if (problemas.length > 0) {
      setError(problemas.map((p) => p.mensaje).join(' '))
      document
        .querySelector(`[data-item-key="${problemas[0].key}"]`)
        ?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      return
    }
    if (itemsValidosFacturaCompra(items).length === 0) {
      setError(mensajeSinItemsFacturaCompra(tipoCompra))
      return
    }
    // docs/71: el ajuste no tiene tope, pero tiene que ser un monto y no dejar el total negativo.
    if (ajusteRedondeo === MONTO_INVALIDO) {
      setError('Revisá el ajuste por redondeo: no es un monto válido.')
      return
    }
    if (totalPreview < 0) {
      setError('El total no puede quedar negativo: el ajuste por redondeo es mayor que el total.')
      return
    }
    // Ítems sin producto del inventario: no suman stock. Se confirman antes de guardar (docs/50).
    // En servicios no hay producto por definición, y una NC sin devolución no toca el stock: no se
    // pregunta (docs/53, docs/55). En una NC con devolución, "no van a restar stock".
    if (accionStock !== null && itemsLibresFacturaCompra(items).length > 0) {
      setConfirmLibres(true)
      return
    }
    await seguirGuardado()
  }

  const contado = pagaDeContado(formaPago, tipoComprobante)

  // Último paso antes de grabar. Contado (docs/57): con caja de Local tiene que haber una abierta
  // (el RPC lo vuelve a validar); después se confirma el pago con un diálogo.
  async function seguirGuardado() {
    setConfirmLibres(false)
    if (!contado) {
      await guardar()
      return
    }
    if (totalPreview <= 0) {
      setError('Para pagar de contado el total de la factura tiene que ser mayor a cero.')
      return
    }
    if (pagoContado.origen === 'turno') {
      setSaving(true)
      const abierta = await hayCajaAbierta(supabase).catch(() => null)
      setSaving(false)
      if (abierta === null) {
        setError('No se pudo verificar si la caja está abierta. Revisá la conexión y volvé a intentar.')
        return
      }
      if (!abierta) {
        setError(`${MENSAJE_SIN_CAJA_CONTADO}. También podés guardarla en cuenta corriente.`)
        return
      }
    }
    setConfirmContado(true)
  }

  // "Volver y vincular": marca los ítems libres y lleva la vista al primero.
  function volverAVincular() {
    setConfirmLibres(false)
    const libres = itemsLibresFacturaCompra(items)
    setItemsConError(new Set(libres.map((it) => it.key)))
    if (libres[0]) {
      document.querySelector(`[data-item-key="${libres[0].key}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }

  // `conBorrador` false: "Guardar igual" después de que el borrador ya no existía (otro lo confirmó o
  // lo eliminó) — se carga sin borrarlo, con el aviso de comprobante repetido a la vista.
  async function guardar(conBorrador = true) {
    setConfirmLibres(false)
    setConfirmSinBorrador(false)
    setConfirmContado(false)
    setSaving(true)
    // Frena el autoguardado y espera la subida en curso: si no, podría llegar después de que la RPC
    // borró el borrador y dejarlo huérfano.
    const idBorrador = await borrador.prepararConfirmacion()
    const borradorId = conBorrador ? idBorrador : null
    const datos = {
      borradorId,
      proveedorId,
      tipoComprobante,
      letra: letra || null,
      puntoVenta: puntoVenta.trim() || null,
      numeroComprobante: numeroComprobante.trim() || null,
      fechaComprobante,
      fechaFiscal: fechaFiscal || null,
      ivaAlicuota,
      tipoCompra,
      ajusteRedondeo: ajustePreview, // docs/71
      items: integrarMarcaEnItemsLibres(items),
      copiadaDeId: copiaDe?.id ?? null,
    }
    // docs/57: contado carga la factura y registra el pago en la misma transacción.
    const { data, error: dbError, status } = contado
      ? await cargarFacturaCompraContado(supabase, { ...datos, origen: pagoContado.origen })
      : await cargarFacturaCompra(supabase, { ...datos, formaPago, devuelveMercaderia })

    if (dbError) {
      setSaving(false)
      borrador.cancelarConfirmacion()
      if (esBorradorInexistente(dbError)) {
        setConfirmSinBorrador(true)
        void duplicado.verificar()
        return
      }
      setError(mensajeErrorGuardado(dbError, status, 'cargar la factura', 'lo que cargaste sigue acá'))
      return
    }
    // La RPC ya borró el borrador en la misma transacción; queda la copia del equipo.
    borrador.finalizar()

    // Contado: la factura quedó pagada, no hay nada a cuenta que ofrecer.
    if (contado) {
      const texto = mensajeContadoGuardado(Number((data as CargarFacturaCompraContadoResultado).monto))
      setSaving(false)
      if (pagoContado.onRegistrado) {
        pagoContado.onRegistrado(texto)
        onSaved()
      } else {
        setContadoGuardado(texto)
      }
      return
    }
    const facturaId = data

    // "Guardando..." sigue mientras se consulta: la factura ya está grabada, no se puede volver a guardar.
    const oferta =
      ofrecerAplicarACuenta && tipoComprobante !== 'nota_credito' && typeof facturaId === 'string'
        ? await buscarOfertaACuenta(facturaId)
        : null
    setSaving(false)
    if (oferta) {
      setOfertaACuenta(oferta)
      return
    }
    onSaved()
  }

  // La factura ya está guardada: si algo falla al consultar, no se ofrece nada y se cierra como siempre.
  async function buscarOfertaACuenta(facturaId: string) {
    try {
      const [aCuenta, facturaRes] = await Promise.all([
        obtenerACuentaProveedor(supabase, proveedorId),
        supabase.from('facturas_compra_saldo').select('*').eq('id', facturaId).maybeSingle(),
      ])
      const factura = facturaRes.data as FacturaCompraSaldo | null
      if (aCuenta > 0 && factura && Number(factura.saldo_pendiente) > 0) return { factura, aCuenta }
    } catch {
      // sin oferta
    }
    return null
  }

  const ocupado = saving || copia.cargando || esperandoCopia
  const columnas: readonly { label: string; align: 'left' | 'right' | 'center'; width: string }[] =
    tipoCompra === 'servicios' ? COLUMNAS_SERVICIOS : COLUMNAS_ITEMS

  // Contado ya guardado (docs/57), sin toast en la app: el aviso reemplaza al formulario y cerrarlo
  // termina como un guardado normal.
  if (contadoGuardado) {
    return (
      <Modal title="Pago de contado" onClose={onSaved} widthClassName="max-w-[440px]" dialogo={{ onEscape: onSaved }}>
        <div className="flex flex-col gap-stack-md">
          <p role="status" className="font-sans text-body-md text-ink">
            {contadoGuardado}
          </p>
          <div className="flex justify-end">
            <button
              type="button"
              data-autofocus
              onClick={onSaved}
              className="rounded bg-accent px-4 py-3 font-sans text-label-bold text-white transition hover:bg-accent-dark"
            >
              Aceptar
            </button>
          </div>
        </div>
      </Modal>
    )
  }

  // La factura ya se guardó: en lugar del formulario, la oferta de aplicar lo a cuenta.
  // Aplicar o "Ahora no" terminan igual que un guardado normal (onSaved).
  if (ofertaACuenta) {
    const { factura, aCuenta } = ofertaACuenta
    const aplicable = Math.min(aCuenta, Number(factura.saldo_pendiente))
    return (
      <AplicarACuentaModal
        supabase={supabase}
        proveedorId={factura.proveedor_id}
        proveedorNombre={proveedores.find((p) => p.id === factura.proveedor_id)?.razon_social ?? ''}
        comprobantes={[factura]}
        facturaIds={[factura.id]}
        aCuenta={aCuenta}
        titulo={`Aplicar ${formatCurrency(aplicable)} a este comprobante`}
        cancelarLabel="Ahora no"
        onClose={onSaved}
        onAplicado={onSaved}
      />
    )
  }

  return (
    <Modal
      title={retomado ? 'Factura de compra · borrador' : copiaDe ? 'Copiar factura' : 'Nueva factura de compra'}
      onClose={onClose}
      cambiosSinGuardar={cambiosSinGuardar}
      cierreBorrador={{ onGuardar: borrador.guardarAhora, onDescartar: borrador.descartar, retomado }}
      minimizable={minimizable}
      etiquetaBandeja={etiquetaBandeja}
      widthClassName="max-w-[1180px]"
      footer={
        <div className="flex flex-col gap-stack-sm">
          <div className="flex items-end justify-between gap-stack-md">
            <div className="flex items-end gap-stack-lg">
              {/* Fuera del <form>: onChangeCapture no lo ve, marca "hay cambios" a mano. */}
              <SelectorAlicuotaIva
                value={ivaComun ?? ivaAlicuota}
                mixto={ivaComun === null}
                onChange={(a) => {
                  setDirty(true)
                  aplicarIvaATodas(a)
                }}
              />
              <div>
                <p className="font-sans text-label-md text-ink-soft">Subtotal</p>
                <p className="font-sans text-body-md text-ink">{formatCurrency(subtotalPreview)}</p>
              </div>
              <div>
                <p className="font-sans text-label-md text-ink-soft">Descuento</p>
                <p className="font-sans text-body-md text-ink">{formatCurrency(descuentoPreview)}</p>
              </div>
              {/* docs/79: con filas mezcladas, sobre qué se calculó el IVA. */}
              {ivaComun === null && (
                <>
                  <div>
                    <p className="font-sans text-label-md text-ink-soft">Gravado 21%</p>
                    <p className="font-sans text-body-md text-ink">{formatCurrency(netoGravadoPreview)}</p>
                  </div>
                  <div>
                    <p className="font-sans text-label-md text-ink-soft">Exento</p>
                    <p className="font-sans text-body-md text-ink">{formatCurrency(netoExentoPreview)}</p>
                  </div>
                </>
              )}
              <div>
                <p className="font-sans text-label-md text-ink-soft">{etiquetaAlicuotaIva(ivaComun ?? 21)}</p>
                <p className="font-sans text-body-md text-ink">{formatCurrency(ivaPreview)}</p>
              </div>
              {/* docs/71: fuera del <form> como el IVA (marca dirty a mano). Suma o resta al total final. */}
              <div className="w-36">
                <label htmlFor={idAjuste} className="font-sans text-label-md text-ink-soft">
                  {AJUSTE_REDONDEO_LABEL}
                </label>
                <MontoInput
                  id={idAjuste}
                  value={ajusteRedondeo}
                  onChange={(v) => {
                    setDirty(true)
                    setAjusteRedondeo(v)
                  }}
                  negativo
                  sinMensaje
                  placeholder="Ej.: -0,02"
                  title="Suma o resta al total final, fuera del IVA. Para restar, poné un - adelante."
                  className="w-full rounded border border-line bg-surface px-2 py-1 text-right font-sans text-body-md text-ink outline-none focus:border-accent"
                />
              </div>
              <div>
                <p className="font-sans text-label-md text-ink-soft">Saldo pendiente</p>
                <p className="font-sans text-body-md text-ink">{formatCurrency(saldoPendientePreview)}</p>
              </div>
            </div>
            <div className="text-right">
              <p className="font-sans text-label-md text-ink-soft">Total factura</p>
              <p className="font-display text-headline-md text-accent-darker">{formatCurrency(totalPreview)}</p>
            </div>
          </div>

          {error && <ErrorText>{error}</ErrorText>}

          <div className="flex items-center justify-end gap-3">
            <div className="mr-auto min-w-0">
              <IndicadorBorrador estado={borrador.estado} />
            </div>
            <BotonCerrarModal className="rounded px-4 py-3 font-sans text-label-bold text-ink-soft hover:bg-bg">
              Cancelar
            </BotonCerrarModal>
            <button
              type="button"
              onClick={() => void borrador.guardarAhora()}
              disabled={ocupado || !hayDatoReal}
              title={hayDatoReal ? undefined : 'Cargá un proveedor, un número o un ítem para guardar el borrador'}
              className="rounded border border-accent px-4 py-3 font-sans text-label-bold text-accent-darker transition hover:bg-accent-light disabled:opacity-60"
            >
              Guardar borrador
            </button>
            <button
              type="submit"
              form={idFormulario}
              disabled={ocupado}
              className="rounded bg-accent px-4 py-3 font-sans text-label-bold text-white transition hover:bg-accent-dark disabled:opacity-60"
            >
              {saving ? 'Guardando...' : 'Guardar factura'}
            </button>
          </div>
        </div>
      }
    >
      {esperandoCopia ? (
        <p role="status" className="font-sans text-body-md text-ink-soft">
          {borradorInicial ? 'Abriendo el borrador…' : 'Cargando la factura a copiar…'}
        </p>
      ) : (
        <form
          id={idFormulario}
          onSubmit={handleSubmit}
          onChangeCapture={() => setDirty(true)}
          // El lector de código de barras manda Enter al terminar cada lectura. En un <form> con
          // botón submit, Enter en cualquier input dispara el envío implícito: con los ítems de
          // arriba ya completos, escanear en una fila nueva guardaba la factura a medio cargar.
          // Acá Enter en un campo nunca guarda — solo el botón "Guardar factura". Pasa al campo
          // siguiente (Enter = Tab); "Cód. barras" y "Producto" tienen su Enter propio (ver
          // useItemFacturaBusqueda).
          onKeyDown={(e) => {
            enterComoTab(e)
            if (e.key === 'Enter' && e.target instanceof HTMLInputElement) {
              e.preventDefault()
              e.stopPropagation()
            }
          }}
          className="flex flex-col gap-stack-md"
        >
          <AvisosBorrador
            estado={borrador.estado}
            autorAjeno={
              borradorInicial && borrador.usuarioId && borradorInicial.usuario_id !== borrador.usuarioId
                ? { nombre: borradorInicial.autor, creado: borradorInicial.created_at }
                : null
            }
            avisosRestauracion={avisosRestauracion}
            onRecargar={() => void recargarBorrador()}
            onGuardarComoNuevo={() => void borrador.guardarComoNuevo()}
          />
          <AvisoCambios titulo="Cambió algo mientras estaba minimizada (lo cargado no cambió):" avisos={avisosMinimizada} />

          {/* Origen de la copia + "Copiar desde…" */}
          <div className="flex flex-wrap items-center justify-between gap-stack-sm">
            {copiaDe ? (
              <p className="flex flex-wrap items-center gap-2 font-sans text-body-md text-ink-soft">
                Copia de
                {onVerOriginal ? (
                  <button
                    type="button"
                    onClick={() => onVerOriginal(copiaDe.id)}
                    className="rounded text-accent-dark underline hover:text-accent-darker focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
                  >
                    {copiaDe.etiqueta}
                  </button>
                ) : (
                  <span className="text-ink">{copiaDe.etiqueta}</span>
                )}
                {copiaDe.anulada && <EstadoBadge variant="red">Anulada</EstadoBadge>}
              </p>
            ) : (
              <span />
            )}
            <div className="flex flex-wrap items-end gap-stack-md">
              <button
                type="button"
                onClick={() => setSelectorAbierto(true)}
                disabled={ocupado}
                className="rounded border border-accent px-3 py-2 font-sans text-label-bold text-accent-darker transition hover:bg-accent-light disabled:opacity-60"
              >
                Copiar desde…
              </button>
              {/* docs/53: define qué columnas tiene la planilla; se elige siempre a mano. */}
              <ControlSegmentado
                legend="Tipo de compra"
                opciones={OPCIONES_TIPO_COMPRA}
                value={tipoCompra}
                onChange={pedirTipoCompra}
                disabled={ocupado}
                resaltado
              />
            </div>
          </div>

          {copia.cargando && (
            <p role="status" className="font-sans text-label-md text-ink-soft">
              Cargando la factura a copiar…
            </p>
          )}
          {copia.error && <ErrorText>{copia.error}</ErrorText>}

          {/* Franja superior — datos del comprobante en una sola fila compacta */}
          <div className="grid grid-cols-2 items-end gap-stack-sm md:grid-cols-8">
            <div className="col-span-2 md:col-span-4">
              <Field label="Proveedor">
                <select value={proveedorId} onChange={(e) => setProveedorId(e.target.value)} className={selectClass}>
                  <option value="">Elegí un proveedor</option>
                  {proveedores.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.razon_social}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <div className="col-span-1 md:col-span-3">
              <Field label="Tipo de comprobante">
                <select
                  value={tipoComprobante}
                  onChange={(e) => cambiarTipo(e.target.value as TipoComprobanteCompra)}
                  className={selectClass}
                >
                  {TIPOS.map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <div className="col-span-1 md:col-span-1">
              <Field label="Letra">
                <select
                  value={letra}
                  onChange={(e) => setLetra(e.target.value as LetraComprobanteCompra | '')}
                  className={selectClass}
                >
                  <option value="">—</option>
                  {LETRAS.map((l) => (
                    <option key={l} value={l}>
                      {l}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            {/* Fila propia al terminar la del proveedor: dentro de su celda desalinearía la franja. */}
            <ObservacionesProveedor
              observaciones={proveedores.find((p) => p.id === proveedorId)?.observaciones}
              className="col-span-2 md:col-span-8"
            />
            <div className="col-span-1 md:col-span-2">
              <Field label="Punto de venta">
                <input value={puntoVenta} onChange={(e) => setPuntoVenta(e.target.value)} className={inputClass} />
              </Field>
            </div>
            <div className="col-span-1 md:col-span-2">
              <Field label="Número">
                <input
                  ref={numeroRef}
                  value={numeroComprobante}
                  onChange={(e) => setNumeroComprobante(e.target.value)}
                  onBlur={() => void duplicado.verificar()}
                  aria-required={Boolean(copiaDe)}
                  placeholder={copiaDe ? 'Obligatorio' : undefined}
                  className={inputClass}
                />
              </Field>
            </div>
            <div className="col-span-1 md:col-span-2">
              <Field label="Fecha comprobante">
                <input
                  type="date"
                  value={fechaComprobante}
                  onChange={(e) => setFechaComprobante(e.target.value)}
                  aria-required
                  className={inputClass}
                />
              </Field>
            </div>
            <div className="col-span-1 md:col-span-2">
              <Field label="Forma de pago">
                {/* docs/57: contado registra el pago en efectivo al guardar; una NC no se paga. */}
                <select
                  value={formaPago}
                  title={
                    tipoComprobante === 'nota_credito'
                      ? 'Una nota de crédito no se paga de contado'
                      : formaPago === 'contado'
                        ? `Contado: al guardar se registra el pago en efectivo (${CAJA_ORIGEN_LABEL[pagoContado.origen]})`
                        : 'Cuenta corriente'
                  }
                  disabled={tipoComprobante === 'nota_credito'}
                  onChange={(e) => setFormaPago(e.target.value as FormaPagoCompra)}
                  className={selectClass}
                >
                  <option value="contado">Contado</option>
                  <option value="cuenta_corriente">Cta. cte.</option>
                </select>
              </Field>
            </div>
          </div>

          {/* docs/55: solo en NC de artículos. Sin marcar, la NC no toca el stock. */}
          {puedeDevolverMercaderia(tipoComprobante, tipoCompra) && (
            <label className="flex cursor-pointer items-start gap-3 self-start rounded border border-line px-3 py-2.5 hover:bg-bg">
              <input
                type="checkbox"
                checked={devuelveMercaderia}
                onChange={(e) => setDevuelveMercaderia(e.target.checked)}
                className="mt-0.5 h-4 w-4 accent-accent"
              />
              <span className="font-sans">
                <span className="block text-label-bold text-ink">Devolución de mercadería</span>
                <span className="block text-label-md text-ink-soft">
                  {devuelveMercaderia
                    ? 'Resta del stock la cantidad de cada ítem, en su depósito.'
                    : 'Sin marcar, la nota de crédito no toca el stock.'}
                </span>
              </span>
            </label>
          )}

          <AvisoComprobanteDuplicado coincidencias={duplicado.coincidencias} />

          {mostrarFechaFiscal ? (
            <div className="grid grid-cols-12 gap-stack-sm">
              <div className="col-span-2">
                <Field label="Fecha fiscal" hint="Opcional">
                  <input
                    type="date"
                    value={fechaFiscal}
                    onChange={(e) => setFechaFiscal(e.target.value)}
                    className={inputClass}
                  />
                </Field>
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setMostrarFechaFiscal(true)}
              className="self-start rounded px-1 font-sans text-label-md text-accent-dark hover:underline"
            >
              + Agregar fecha fiscal (opcional)
            </button>
          )}

          {/* Tabla de ítems tipo planilla — sin scroll interno propio, crece con la página */}
          <p className="font-sans text-label-bold text-ink">
            {tipoCompra === 'servicios' ? 'Servicios de la factura' : 'Ítems de la factura'}
          </p>

          <table className="w-full table-fixed border-collapse">
            <colgroup>
              {columnas.map((c) => (
                <col key={c.label || 'accion'} style={{ width: c.width }} />
              ))}
            </colgroup>
            <thead>
              <tr className="border-b border-line">
                {columnas.map((c) => (
                  <th
                    key={c.label || 'accion'}
                    className={`px-2 py-2 font-sans text-label-md text-ink-soft ${
                      c.align === 'right' ? 'text-right' : c.align === 'center' ? 'text-center' : 'text-left'
                    }`}
                  >
                    {c.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {items.map((item, i) => (
                <ItemFacturaRow
                  key={item.key}
                  item={item}
                  index={i}
                  servicios={tipoCompra === 'servicios'}
                  puedeEliminar={items.length > 1}
                  proveedores={proveedores}
                  supabase={supabase}
                  crearProducto={crearProducto}
                  editarProducto={editarProducto}
                  conError={itemsConError.has(item.key)}
                  cambioPrecio={cambiosPrecio.get(item.key)}
                  focoCodigo={foco?.key === item.key ? foco.n : 0}
                  onAvanzar={() => avanzarDesde(item.key)}
                  ivaComprobante={ivaAlicuota}
                  onChange={(cambios) => actualizarItem(item.key, cambios)}
                  onEliminar={() => eliminarItem(item.key)}
                />
              ))}
            </tbody>
          </table>

          <button
            type="button"
            onClick={agregarItem}
            className="self-start rounded px-3 py-2 font-sans text-label-bold text-accent-dark hover:bg-accent-light"
          >
            + Agregar ítem
          </button>
        </form>
      )}

      {/* Fuera del <form>: el Enter del buscador del selector no tiene que llegar al formulario. */}
      {selectorAbierto && (
        <SelectorFacturaCopiaModal
          supabase={supabase}
          proveedores={proveedores}
          proveedorInicial={proveedorId}
          onClose={() => setSelectorAbierto(false)}
          onElegir={(id) => {
            setSelectorAbierto(false)
            copia.limpiarError()
            copia.pedirCopia(id)
          }}
        />
      )}

      {tipoCompraPendiente && (
        <ConfirmDialog
          title={`Cambiar a ${TIPO_COMPRA_LABEL[tipoCompraPendiente].toLowerCase()}`}
          mensaje={`Los ítems cargados se borran: ${
            tipoCompraPendiente === 'servicios'
              ? 'un servicio no lleva producto, código ni cantidad.'
              : 'un artículo lleva producto y cantidad.'
          } La cabecera (proveedor, comprobante, fechas e IVA) queda igual.`}
          confirmLabel="Cambiar y borrar ítems"
          onCancel={() => setTipoCompraPendiente(null)}
          onConfirm={() => aplicarTipoCompra(tipoCompraPendiente)}
        />
      )}

      {copia.pendiente && (
        <ConfirmDialog
          title="Reemplazar lo cargado"
          mensaje="Se reemplaza todo lo que hay en el formulario (cabecera e ítems) por los datos de la factura elegida."
          confirmLabel="Reemplazar"
          onCancel={copia.cancelarReemplazo}
          onConfirm={copia.confirmarReemplazo}
        />
      )}

      {confirmLibres && (
        <ConfirmDialog
          title={accionStock === 'resta' ? 'Ítems que no restan stock' : 'Ítems que no suman stock'}
          mensaje={mensajeItemsLibresFacturaCompra(itemsLibresFacturaCompra(items), accionStock ?? 'suma')}
          confirmLabel={accionStock === 'resta' ? 'Guardar sin restar stock' : 'Guardar sin sumar stock'}
          cancelLabel="Volver y vincular"
          confirmando={saving}
          onCancel={volverAVincular}
          onConfirm={() => void seguirGuardado()}
        />
      )}

      {confirmContado && (
        <ConfirmDialog
          title="Pago de contado"
          mensaje={mensajeConfirmacionContado({
            proveedor: proveedores.find((p) => p.id === proveedorId)?.razon_social ?? '',
            monto: totalPreview,
            origen: pagoContado.origen,
            usuario: pagoContado.usuarioNombre,
          })}
          confirmLabel="Confirmar y guardar"
          cancelLabel="Volver"
          confirmando={saving}
          onCancel={() => setConfirmContado(false)}
          onConfirm={() => void guardar()}
        />
      )}

      {confirmSinBorrador && (
        <ConfirmDialog
          title="El borrador ya no existe"
          mensaje="Otro usuario lo confirmó o lo eliminó mientras lo editabas. La factura no se cargó: revisá en el listado (o el aviso de comprobante repetido) que no esté cargada antes de guardarla igual."
          confirmLabel="Guardar igual"
          cancelLabel="Volver"
          confirmando={saving}
          onCancel={() => setConfirmSinBorrador(false)}
          onConfirm={() => void guardar(false)}
        />
      )}
    </Modal>
  )
}
