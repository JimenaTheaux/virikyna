import {
  diasDesde,
  diasSeleccionados,
  fechaAR,
  fechasAnalisis,
  formatFechaCorta,
  plataParada,
  type FilaAnalisisPrecio,
  type FiltrosAnalisis,
  type TablaExport,
} from '@virikyna/shared'

export const TITULO_MODO: Record<FiltrosAnalisis['modo'], string> = {
  liquidar: 'Para liquidar — quietos',
  subir: 'Para subir — se venden con precio viejo',
}

// "Sin ventas del 02/11/2026 al 16/12/2026 (45 días) · precio sin cambiar desde el 02/11/2026 ·
// marca BLUMEN · 16/12/2026 · 312 productos". Va como subtítulo del Excel y del PDF.
export function describirFiltros(
  filtros: FiltrosAnalisis,
  extras: { marca?: string; proveedor?: string; cantidad: number; hoy: string; soloTildados?: boolean },
): string {
  const { ventaDesde, ventaHasta, precioDesde } = fechasAnalisis(filtros, extras.hoy)
  const dias = diasSeleccionados(ventaDesde, ventaHasta)
  const partes = [
    `${filtros.modo === 'liquidar' ? 'Sin ventas' : 'Con ventas'} del ${formatFechaCorta(ventaDesde)} al ${formatFechaCorta(ventaHasta)} (${dias} día${dias === 1 ? '' : 's'})`,
    `precio sin cambiar desde el ${formatFechaCorta(precioDesde)}`,
  ]
  if (extras.marca) partes.push(`marca ${extras.marca}`)
  if (extras.proveedor) partes.push(`proveedor ${extras.proveedor}`)
  if (filtros.tipoPrecio === 'manual') partes.push('solo precio manual')
  if (filtros.tipoPrecio === 'costo') partes.push('solo precio por costo')
  if (filtros.q.trim()) partes.push(`búsqueda "${filtros.q.trim()}"`)
  if (filtros.revisados) partes.push('marcados como revisados')
  partes.push(formatFechaCorta(extras.hoy))
  partes.push(
    `${extras.cantidad} producto${extras.cantidad === 1 ? '' : 's'}${extras.soloTildados ? ` tildado${extras.cantidad === 1 ? '' : 's'}` : ''}`,
  )
  return partes.join(' · ')
}

// Excel: todas las columnas, valores reales (números, importes y fechas), y "Precio nuevo" vacía
// para completar.
export function tablaExcel(filas: FilaAnalisisPrecio[], titulo: string, subtitulo: string, hoy: string): TablaExport {
  return {
    titulo,
    subtitulo,
    hoja: 'Precios para revisar',
    columnas: [
      { titulo: 'Producto', tipo: 'texto', ancho: 38 },
      { titulo: 'Descripción', tipo: 'texto', ancho: 24 },
      { titulo: 'Código', tipo: 'texto', ancho: 16 },
      { titulo: 'Marca', tipo: 'texto', ancho: 16 },
      { titulo: 'Proveedor', tipo: 'texto', ancho: 26 },
      { titulo: 'Stock', tipo: 'numero', ancho: 8 },
      { titulo: 'Precio actual', tipo: 'moneda', ancho: 14 },
      { titulo: 'Tipo de precio', tipo: 'texto', ancho: 12 },
      { titulo: 'Precio sin cambiar desde', tipo: 'fecha', ancho: 13 },
      { titulo: 'Días sin cambio', tipo: 'entero', ancho: 9 },
      { titulo: 'Última venta', tipo: 'fecha', ancho: 12 },
      { titulo: 'Días sin vender', tipo: 'entero', ancho: 9 },
      { titulo: 'Vendido 30 días', tipo: 'numero', ancho: 9 },
      { titulo: 'Vendido 90 días', tipo: 'numero', ancho: 9 },
      { titulo: '$ parado (stock × precio)', tipo: 'moneda', ancho: 16 },
      { titulo: 'Precio nuevo', tipo: 'moneda', ancho: 14 },
    ],
    filas: filas.map((f) => [
      f.nombre,
      f.descripcion,
      f.codigo,
      f.marca,
      f.proveedor,
      f.stock,
      f.precioVenta,
      f.precioManual ? 'Manual' : 'Por costo',
      fechaAR(f.ultimoCambioPrecio),
      diasDesde(f.ultimoCambioPrecio, hoy),
      f.ultimaVenta ? fechaAR(f.ultimaVenta) : 'Nunca',
      f.ultimaVenta ? diasDesde(f.ultimaVenta, hoy) : null,
      f.unidades30,
      f.unidades90,
      plataParada(f),
      null,
    ]),
  }
}

// PDF para imprimir: menos columnas (A4 apaisado) y "Precio nuevo" ancha para escribir a mano.
export function tablaPdf(filas: FilaAnalisisPrecio[], titulo: string, subtitulo: string): TablaExport {
  return {
    titulo,
    subtitulo,
    columnas: [
      { titulo: 'Producto', tipo: 'texto', ancho: 29 },
      { titulo: 'Código', tipo: 'texto', ancho: 14 },
      { titulo: 'Marca', tipo: 'texto', ancho: 11 },
      { titulo: 'Proveedor', tipo: 'texto', ancho: 15 },
      { titulo: 'Stock', tipo: 'numero', ancho: 6 },
      { titulo: 'Precio actual', tipo: 'moneda', ancho: 14 },
      { titulo: 'Sin cambio desde', tipo: 'fecha', ancho: 9 },
      { titulo: 'Última venta', tipo: 'texto', ancho: 9 },
      { titulo: 'Vend. 90 d', tipo: 'numero', ancho: 6 },
      { titulo: '$ parado', tipo: 'moneda', ancho: 14 },
      { titulo: 'Precio nuevo', tipo: 'texto', ancho: 12 },
    ],
    filas: filas.map((f) => [
      f.descripcion ? `${f.nombre} — ${f.descripcion}` : f.nombre,
      f.codigo,
      f.marca,
      f.proveedor,
      f.stock,
      f.precioVenta,
      fechaAR(f.ultimoCambioPrecio),
      f.ultimaVenta ? formatFechaCorta(fechaAR(f.ultimaVenta)) : 'Nunca',
      f.unidades90,
      plataParada(f),
      '',
    ]),
  }
}

export function nombreExport(filtros: FiltrosAnalisis, hoy: string): string {
  return `Precios para revisar - ${filtros.modo === 'liquidar' ? 'liquidar' : 'subir'} - ${hoy}`
}
