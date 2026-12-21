import { textoParaBuscar } from './texto.ts'

// Dashboard › Análisis › Precios para revisar (docs/81). La base devuelve una fila por producto activo,
// inventariable y con stock (analisis_precios_productos); acá se aplican los criterios y filtros, así
// cambiar los días o un filtro no vuelve a consultar.
//
// Dos listas, para las dos decisiones de la dueña:
//   · liquidar — QUIETOS: sin ventas entre "desde" y "hasta" (o nunca vendidos) y con el precio sin
//     cambiar desde una fecha. Primero lo que más plata tiene parada (stock × precio).
//   · subir — SE VENDEN CON PRECIO VIEJO: con ventas entre "desde" y "hasta" y el precio sin cambiar
//     desde una fecha. Primero lo que más se vende.
// Las fechas las elige la dueña (2026-12-21; antes eran 30/45/60/90 días fijos) y son inclusive. El
// precio no lleva "hasta": siempre es hasta hoy, así lo que ya se actualizó sale de la lista.
// El alta cuenta como cambio de precio: un producto cargado después de esa fecha no aparece.

export type FilaAnalisisPrecio = {
  productoId: string
  nombre: string
  descripcion: string | null
  marca: string | null
  proveedorId: string | null
  proveedor: string | null
  codigo: string | null
  stock: number
  precioVenta: number
  precioManual: boolean
  costo: number | null
  alta: string // timestamptz
  ultimoCambioPrecio: string // timestamptz (historial de precios; el alta cuenta)
  ultimaVenta: string | null // timestamptz; null = nunca (desde el 19/10/2026)
  unidades30: number
  unidades90: number
  revisadoHasta: string | null // YYYY-MM-DD: "Revisado, dejar el precio" hasta esa fecha
}

export type ModoAnalisis = 'liquidar' | 'subir'
export type TipoPrecioFiltro = 'todos' | 'manual' | 'costo'

export type FiltrosAnalisis = {
  modo: ModoAnalisis
  // Fechas YYYY-MM-DD, inclusive. '' = por defecto: últimos 45 días / hasta hoy (ver fechasAnalisis).
  ventaDesde: string
  ventaHasta: string
  precioDesde: string
  q: string
  marca: string // '' = todas
  proveedor: string // id; '' = todos
  tipoPrecio: TipoPrecioFiltro
  revisados: boolean // true = solo los marcados "revisado" vigentes; false = se ocultan
}

export const DIAS_POR_DEFECTO = 45 // decisión de la dueña, 2026-12-16
export const DIAS_REVISADO = 60

export const FILTROS_ANALISIS_INICIALES: FiltrosAnalisis = {
  modo: 'liquidar',
  ventaDesde: '',
  ventaHasta: '',
  precioDesde: '',
  q: '',
  marca: '',
  proveedor: '',
  tipoPrecio: 'todos',
  revisados: false,
}

const fechaEnAR = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Argentina/Buenos_Aires',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

// YYYY-MM-DD del instante, en hora argentina.
export function fechaAR(iso: string | Date): string {
  return fechaEnAR.format(typeof iso === 'string' ? new Date(iso) : iso)
}

// Días de calendario (hora AR) entre la fecha y `hoy` (YYYY-MM-DD). Hoy = 0.
export function diasDesde(iso: string, hoy: string): number {
  const desde = Date.parse(`${fechaAR(iso)}T00:00:00Z`)
  const hasta = Date.parse(`${hoy}T00:00:00Z`)
  return Math.max(0, Math.round((hasta - desde) / 86_400_000))
}

export type FechasAnalisis = { ventaDesde: string; ventaHasta: string; precioDesde: string }

// Fechas efectivas de los filtros. Los '' se resuelven acá y no al guardarlos: con la app abierta de un
// día para el otro, "hasta hoy" sigue siendo hoy.
export function fechasAnalisis(filtros: Partial<FechasAnalisis>, hoy: string): FechasAnalisis {
  const porDefecto = new Date(Date.parse(`${hoy}T00:00:00Z`) - (DIAS_POR_DEFECTO - 1) * 86_400_000).toISOString().slice(0, 10)
  return {
    ventaDesde: filtros.ventaDesde || porDefecto,
    ventaHasta: filtros.ventaHasta || hoy,
    precioDesde: filtros.precioDesde || porDefecto,
  }
}

// Días seleccionados entre dos fechas, contando las dos puntas. 0 = al revés ("desde" después de "hasta").
export function diasSeleccionados(desde: string, hasta: string): number {
  const dias = Math.round((Date.parse(`${hasta}T00:00:00Z`) - Date.parse(`${desde}T00:00:00Z`)) / 86_400_000) + 1
  return Math.max(0, dias)
}

export function plataParada(f: Pick<FilaAnalisisPrecio, 'stock' | 'precioVenta'>): number {
  return Math.round(f.stock * f.precioVenta * 100) / 100
}

export function revisadoVigente(f: Pick<FilaAnalisisPrecio, 'revisadoHasta'>, hoy: string): boolean {
  return !!f.revisadoHasta && f.revisadoHasta >= hoy
}

// ¿Entra en la lista del modo? (sin búsqueda ni filtros de marca/proveedor/precio/revisados)
// `vendidos`: productos con ventas entre las fechas. Hace falta solo con un "hasta" anterior a hoy: ahí
// la última venta puede ser posterior al período y no dice si además vendió adentro.
export function cumpleCriterio(
  f: FilaAnalisisPrecio,
  filtros: Pick<FiltrosAnalisis, 'modo'> & Partial<FechasAnalisis>,
  hoy: string,
  vendidos?: ReadonlySet<string>,
): boolean {
  if (f.stock <= 0) return false
  const { ventaDesde, ventaHasta, precioDesde } = fechasAnalisis(filtros, hoy)
  if (ventaDesde > ventaHasta || precioDesde > hoy) return false
  if (fechaAR(f.ultimoCambioPrecio) >= precioDesde) return false
  const ultima = f.ultimaVenta ? fechaAR(f.ultimaVenta) : null
  const vendio =
    ultima !== null && ultima >= ventaDesde && (ultima <= ventaHasta || ventaHasta >= hoy || (vendidos?.has(f.productoId) ?? false))
  return filtros.modo === 'liquidar' ? !vendio : vendio
}

export function textoBusquedaAnalisis(f: FilaAnalisisPrecio): string {
  return textoParaBuscar([f.nombre, f.descripcion, f.marca, f.proveedor, f.codigo].filter(Boolean).join(' '))
}

// Criterio del modo + revisados. Base de los contadores por marca/proveedor (antes de esos filtros).
export function filtrarPorCriterio(
  filas: FilaAnalisisPrecio[],
  filtros: FiltrosAnalisis,
  hoy: string,
  vendidos?: ReadonlySet<string>,
): FilaAnalisisPrecio[] {
  return filas.filter((f) => cumpleCriterio(f, filtros, hoy, vendidos) && revisadoVigente(f, hoy) === filtros.revisados)
}

export function filtrarAnalisis(
  filas: FilaAnalisisPrecio[],
  filtros: FiltrosAnalisis,
  hoy: string,
  vendidos?: ReadonlySet<string>,
): FilaAnalisisPrecio[] {
  const q = textoParaBuscar(filtros.q)
  const palabras = q ? q.split(/\s+/) : []
  return filtrarPorCriterio(filas, filtros, hoy, vendidos).filter((f) => {
    if (filtros.marca && (f.marca ?? '') !== filtros.marca) return false
    if (filtros.proveedor && f.proveedorId !== filtros.proveedor) return false
    if (filtros.tipoPrecio === 'manual' && !f.precioManual) return false
    if (filtros.tipoPrecio === 'costo' && f.precioManual) return false
    if (palabras.length > 0) {
      const texto = textoBusquedaAnalisis(f)
      if (!palabras.every((p) => texto.includes(p))) return false
    }
    return true
  })
}

export type CampoOrdenAnalisis = 'producto' | 'marca' | 'proveedor' | 'stock' | 'precio' | 'cambio' | 'venta' | 'vendido' | 'parado'
export type OrdenAnalisis = { campo: CampoOrdenAnalisis; dir: 'asc' | 'desc' }

export const ORDEN_POR_MODO: Record<ModoAnalisis, OrdenAnalisis> = {
  liquidar: { campo: 'parado', dir: 'desc' },
  subir: { campo: 'vendido', dir: 'desc' },
}

const texto = (a: string | null, b: string | null) => {
  // Vacíos siempre al final, en cualquier dirección.
  if (!a && !b) return 0
  if (!a) return Number.POSITIVE_INFINITY
  if (!b) return Number.NEGATIVE_INFINITY
  return a.localeCompare(b, 'es')
}

export function ordenarAnalisis(filas: FilaAnalisisPrecio[], orden: OrdenAnalisis): FilaAnalisisPrecio[] {
  const signo = orden.dir === 'asc' ? 1 : -1
  const valor = (f: FilaAnalisisPrecio): number => {
    switch (orden.campo) {
      case 'stock':
        return f.stock
      case 'precio':
        return f.precioVenta
      case 'cambio':
        return Date.parse(f.ultimoCambioPrecio)
      case 'venta':
        // Nunca vendido = lo más viejo de todo.
        return f.ultimaVenta ? Date.parse(f.ultimaVenta) : 0
      case 'vendido':
        return f.unidades90 * 1_000_000 + f.unidades30
      case 'parado':
        return plataParada(f)
      default:
        return 0
    }
  }
  return [...filas].sort((a, b) => {
    let c: number
    if (orden.campo === 'producto' || orden.campo === 'marca' || orden.campo === 'proveedor') {
      const campo = orden.campo === 'producto' ? 'nombre' : orden.campo
      c = texto(a[campo], b[campo])
      if (!Number.isFinite(c)) return c > 0 ? 1 : -1 // vacíos al final sin importar la dirección
      c *= signo
    } else {
      c = (valor(a) - valor(b)) * signo
    }
    return c || a.nombre.localeCompare(b.nombre, 'es')
  })
}

// Opciones con cantidad ("BLUMEN (329)") para los filtros de marca y proveedor, sobre la lista del
// modo (antes de filtrar por marca/proveedor), de mayor a menor. Sin vacíos: los que no tienen no
// aparecen (decisión de la dueña).
export function conteoPor(filas: FilaAnalisisPrecio[], campo: 'marca' | 'proveedor'): { value: string; label: string; cantidad: number }[] {
  const mapa = new Map<string, { label: string; cantidad: number }>()
  for (const f of filas) {
    const value = campo === 'marca' ? f.marca : f.proveedorId
    const label = campo === 'marca' ? f.marca : f.proveedor
    if (!value || !label) continue
    const actual = mapa.get(value) ?? { label, cantidad: 0 }
    actual.cantidad += 1
    mapa.set(value, actual)
  }
  return [...mapa.entries()]
    .map(([value, { label, cantidad }]) => ({ value, label: `${label} (${cantidad})`, cantidad }))
    .sort((a, b) => b.cantidad - a.cantidad || a.label.localeCompare(b.label, 'es'))
}

// Fila cruda de la RPC → FilaAnalisisPrecio.
export type FilaAnalisisPrecioDb = {
  producto_id: string
  nombre: string
  descripcion: string | null
  marca: string | null
  proveedor_id: string | null
  proveedor: string | null
  codigo: string | null
  stock: number | string
  precio_venta: number | string
  precio_manual: boolean
  costo: number | string | null
  alta: string
  ultimo_cambio_precio: string
  ultima_venta: string | null
  unidades_30: number | string
  unidades_90: number | string
  revisado_hasta: string | null
}

export function mapearFilaAnalisis(f: FilaAnalisisPrecioDb): FilaAnalisisPrecio {
  return {
    productoId: f.producto_id,
    nombre: f.nombre,
    descripcion: f.descripcion,
    marca: f.marca,
    proveedorId: f.proveedor_id,
    proveedor: f.proveedor,
    codigo: f.codigo,
    stock: Number(f.stock),
    precioVenta: Number(f.precio_venta),
    precioManual: f.precio_manual,
    costo: f.costo === null ? null : Number(f.costo),
    alta: f.alta,
    ultimoCambioPrecio: f.ultimo_cambio_precio,
    ultimaVenta: f.ultima_venta,
    unidades30: Number(f.unidades_30),
    unidades90: Number(f.unidades_90),
    revisadoHasta: f.revisado_hasta,
  }
}
