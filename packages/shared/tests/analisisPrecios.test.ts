// node --test packages/shared/tests  (npm test desde la raíz)
// Dashboard › Análisis (docs/81): criterios de "liquidar" y "subir", filtros, orden y conteos.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  conteoPor,
  cumpleCriterio,
  diasDesde,
  FILTROS_ANALISIS_INICIALES,
  filtrarAnalisis,
  ordenarAnalisis,
  plataParada,
  type FilaAnalisisPrecio,
} from '../lib/analisisPrecios.ts'

const HOY = '2026-12-16'
// 12:00 hora AR de un día dado (15:00 UTC).
const dia = (fecha: string) => `${fecha}T15:00:00Z`

function fila(p: Partial<FilaAnalisisPrecio> & { nombre: string }): FilaAnalisisPrecio {
  return {
    productoId: p.nombre,
    descripcion: null,
    marca: null,
    proveedorId: null,
    proveedor: null,
    codigo: null,
    stock: 2,
    precioVenta: 1000,
    precioManual: true,
    costo: null,
    alta: dia('2026-10-13'),
    ultimoCambioPrecio: dia('2026-10-13'),
    ultimaVenta: null,
    unidades30: 0,
    unidades90: 0,
    revisadoHasta: null,
    ...p,
  }
}

test('diasDesde cuenta días de calendario en hora argentina', () => {
  assert.equal(diasDesde(dia('2026-12-16'), HOY), 0)
  assert.equal(diasDesde(dia('2026-11-01'), HOY), 45)
  // 01:00 UTC del 16/12 = 22:00 del 15/12 en Argentina → 1 día.
  assert.equal(diasDesde('2026-12-16T01:00:00Z', HOY), 1)
})

test('liquidar: nunca vendido o sin venta hace ≥ N días, con precio viejo', () => {
  const f = { modo: 'liquidar' as const, diasSinVenta: 45, diasPrecio: 45 }
  assert.equal(cumpleCriterio(fila({ nombre: 'NUNCA' }), f, HOY), true)
  assert.equal(cumpleCriterio(fila({ nombre: 'VIEJA', ultimaVenta: dia('2026-11-01') }), f, HOY), true) // 45 días justos
  assert.equal(cumpleCriterio(fila({ nombre: 'RECIENTE', ultimaVenta: dia('2026-11-02') }), f, HOY), false)
  // Precio cambiado hace poco (o alta reciente): no entra.
  assert.equal(cumpleCriterio(fila({ nombre: 'NUEVO', alta: dia('2026-12-01'), ultimoCambioPrecio: dia('2026-12-01') }), f, HOY), false)
  // Sin stock: no entra.
  assert.equal(cumpleCriterio(fila({ nombre: 'SIN STOCK', stock: 0 }), f, HOY), false)
})

test('subir: vendió en los últimos N días con el precio sin cambiar hace ≥ M', () => {
  const f = { modo: 'subir' as const, diasSinVenta: 45, diasPrecio: 45 }
  assert.equal(cumpleCriterio(fila({ nombre: 'VENDE', ultimaVenta: dia('2026-12-10') }), f, HOY), true)
  assert.equal(cumpleCriterio(fila({ nombre: 'NUNCA' }), f, HOY), false)
  assert.equal(cumpleCriterio(fila({ nombre: 'VIEJA', ultimaVenta: dia('2026-11-01') }), f, HOY), false)
  assert.equal(
    cumpleCriterio(fila({ nombre: 'YA SUBIDO', ultimaVenta: dia('2026-12-10'), ultimoCambioPrecio: dia('2026-12-05') }), f, HOY),
    false,
  )
})

test('filtros: búsqueda por palabras, marca, proveedor, tipo de precio y revisados', () => {
  const filas = [
    fila({ nombre: 'PELOTA', marca: 'BLUMEN', proveedorId: 'p1', proveedor: 'DISTRIBUIDORA BLUMEN', codigo: '779' }),
    fila({ nombre: 'CAMIÓN', marca: 'FAYDI', proveedorId: 'p2', proveedor: 'FAYDI S.A.', precioManual: false, costo: 500 }),
    fila({ nombre: 'AUTITO', marca: 'BLUMEN', revisadoHasta: '2027-01-10' }),
  ]
  const base = FILTROS_ANALISIS_INICIALES
  const nombres = (fs: FilaAnalisisPrecio[]) => fs.map((f) => f.nombre).sort()
  assert.deepEqual(nombres(filtrarAnalisis(filas, base, HOY)), ['CAMIÓN', 'PELOTA']) // AUTITO revisado: oculto
  assert.deepEqual(nombres(filtrarAnalisis(filas, { ...base, revisados: true }, HOY)), ['AUTITO'])
  assert.deepEqual(nombres(filtrarAnalisis(filas, { ...base, q: 'distribuidora pelo' }, HOY)), ['PELOTA'])
  assert.deepEqual(nombres(filtrarAnalisis(filas, { ...base, q: 'camion' }, HOY)), ['CAMIÓN']) // sin acentos
  assert.deepEqual(nombres(filtrarAnalisis(filas, { ...base, q: '779' }, HOY)), ['PELOTA'])
  assert.deepEqual(nombres(filtrarAnalisis(filas, { ...base, marca: 'FAYDI' }, HOY)), ['CAMIÓN'])
  assert.deepEqual(nombres(filtrarAnalisis(filas, { ...base, proveedor: 'p1' }, HOY)), ['PELOTA'])
  assert.deepEqual(nombres(filtrarAnalisis(filas, { ...base, tipoPrecio: 'costo' }, HOY)), ['CAMIÓN'])
  assert.deepEqual(nombres(filtrarAnalisis(filas, { ...base, tipoPrecio: 'manual' }, HOY)), ['PELOTA'])
  // Revisado vencido vuelve a aparecer.
  assert.deepEqual(nombres(filtrarAnalisis([fila({ nombre: 'X', revisadoHasta: '2026-12-15' })], base, HOY)), ['X'])
})

test('orden: plata parada, vendidos, y vacíos al final en marca/proveedor', () => {
  const a = fila({ nombre: 'A', stock: 1, precioVenta: 5000, unidades90: 1, marca: 'ZETA' })
  const b = fila({ nombre: 'B', stock: 10, precioVenta: 1000, unidades90: 7 })
  const c = fila({ nombre: 'C', stock: 3, precioVenta: 100, unidades90: 7, unidades30: 2, marca: 'ALFA' })
  assert.equal(plataParada(b), 10000)
  assert.deepEqual(ordenarAnalisis([a, b, c], { campo: 'parado', dir: 'desc' }).map((f) => f.nombre), ['B', 'A', 'C'])
  assert.deepEqual(ordenarAnalisis([a, b, c], { campo: 'vendido', dir: 'desc' }).map((f) => f.nombre), ['C', 'B', 'A'])
  assert.deepEqual(ordenarAnalisis([a, b, c], { campo: 'marca', dir: 'asc' }).map((f) => f.nombre), ['C', 'A', 'B'])
  assert.deepEqual(ordenarAnalisis([a, b, c], { campo: 'marca', dir: 'desc' }).map((f) => f.nombre), ['A', 'C', 'B'])
  // Nunca vendido = lo más viejo.
  const v = fila({ nombre: 'V', ultimaVenta: dia('2026-11-20') })
  assert.deepEqual(ordenarAnalisis([v, a], { campo: 'venta', dir: 'asc' }).map((f) => f.nombre), ['A', 'V'])
})

test('conteoPor: cantidades sin vacíos, de mayor a menor', () => {
  const filas = [
    fila({ nombre: '1', marca: 'BLUMEN', proveedorId: 'p1', proveedor: 'BLUMEN SA' }),
    fila({ nombre: '2', marca: 'BLUMEN' }),
    fila({ nombre: '3', marca: 'FAYDI', proveedorId: 'p1', proveedor: 'BLUMEN SA' }),
    fila({ nombre: '4' }),
  ]
  assert.deepEqual(conteoPor(filas, 'marca'), [
    { value: 'BLUMEN', label: 'BLUMEN (2)', cantidad: 2 },
    { value: 'FAYDI', label: 'FAYDI (1)', cantidad: 1 },
  ])
  assert.deepEqual(conteoPor(filas, 'proveedor'), [{ value: 'p1', label: 'BLUMEN SA (2)', cantidad: 2 }])
})
