// node --test packages/shared/tests  (npm test desde la raíz)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  calcularPrecio,
  cambiosPrecioFactura,
  costoConDescuento,
  costoConPorcentaje,
  formulaPrecioVenta,
  precioManualConPorcentaje,
  redondearPrecioVenta,
  type ProductoPrecioActual,
} from '../lib/precios.ts'

// Sin márgenes ni IVA el precio calculado es el costo: sirve para probar solo el redondeo.
const venta = (costo: number | string) => calcularPrecio({ costo, margen1: 0, margen2: 0, iva: 0 }).venta

// Mismos casos que el bloque de tests de docs/30_redondeo_escalonado.sql: [base, esperado].
const CASOS_REDONDEO: [number, number][] = [
  [0, 0], [49, 0], [50, 100], [149, 100], [150, 200], [449.99, 400], [450, 500],
  [499, 500], [500, 500], [700, 500], [700.01, 1000], [6000, 6000],
  [6100, 6000], [6200, 6000], [6200.01, 6500], [6300, 6500], [6500, 6500],
  [6700, 6500], [6700.01, 7000], [6800, 7000], [9700, 9500], [9750, 10000],
  [9999.99, 10000], [10000, 10000], [10400, 10000], [11200, 11000],
  [11499.99, 11000], [11500, 12000], [11680, 12000],
]

test('redondeo escalonado: los 29 casos de docs/30', () => {
  for (const [base, esperado] of CASOS_REDONDEO) {
    assert.equal(redondearPrecioVenta(base), esperado, `redondearPrecioVenta(${base})`)
  }
})

test('calcularPrecio usa la misma regla (venta = redondeo de calculado)', () => {
  for (const [base, esperado] of CASOS_REDONDEO) {
    assert.equal(venta(base), esperado, `calcularPrecio(costo ${base}).venta`)
  }
})

test('redondeo: la base es ROUND(x, 2) y acepta texto', () => {
  assert.equal(redondearPrecioVenta(6200.004), 6000) // → 6200,00 → baja
  assert.equal(redondearPrecioVenta(6200.005), 6500) // → 6200,01 → sube
  assert.equal(redondearPrecioVenta('449.995'), 500) // → 450,00 → sube
  assert.equal(redondearPrecioVenta(''), 0)
})

test('calculado, venta y ajuste con márgenes e IVA', () => {
  // 1000 × 1,2 × 1,1 × 1,21 = 1597,20 → resto 97,20 → baja a 1500
  assert.deepEqual(calcularPrecio({ costo: 1000, margen1: 20, margen2: 10, iva: 21 }), {
    calculado: 1597.2,
    venta: 1500,
    ajuste: -97.2,
    manual: false,
  })
  // 1500 × 1,155 × 1,21 = 2096,325 → calculado 2096,33 (la mitad redondea hacia afuera) → 2000
  assert.deepEqual(calcularPrecio({ costo: 1500, margen1: 15.5, margen2: 0, iva: 21 }), {
    calculado: 2096.33,
    venta: 2000,
    ajuste: -96.33,
    manual: false,
  })
  // 9000 × 1,21 = 10890 → múltiplo de 1000 → 11000
  assert.deepEqual(calcularPrecio({ costo: 9000, margen1: 0, margen2: 0, iva: 21 }), {
    calculado: 10890,
    venta: 11000,
    ajuste: 110,
    manual: false,
  })
})

test('entradas de formulario: texto, vacío, inválido, más de 2 decimales', () => {
  assert.equal(venta(''), 0)
  assert.equal(venta('abc'), 0)
  assert.equal(calcularPrecio({ costo: '100', margen1: '33.333', margen2: '', iva: '21' }).calculado, 161.33)
})

test('punto flotante: 2,675 redondea como NUMERIC (2,68), no como double (2,67)', () => {
  assert.equal(calcularPrecio({ costo: '2.675', margen1: 0, margen2: 0, iva: 0 }).calculado, 2.68)
})

test('costoConPorcentaje = ROUND(costo × (1 + p/100), 2)', () => {
  assert.equal(costoConPorcentaje(1000, 10), 1100)
  assert.equal(costoConPorcentaje(1000, '-12.5'), 875)
  assert.equal(costoConPorcentaje(1234.56, '7.5'), 1327.15) // 1327,152
  assert.equal(costoConPorcentaje(10.05, '5'), 10.55) // 10,5525
  assert.equal(costoConPorcentaje(0.1, '5'), 0.11) // 0,105 → mitad hacia afuera
})

const producto = (extra: Partial<ProductoPrecioActual> = {}): ProductoPrecioActual => ({
  costo: 1000,
  margen_1: 0,
  margen_2: 0,
  iva_porcentaje: 21,
  proveedor_id: 'prov-a',
  precio_venta: 1500, // 1210 → resto 210 → 1500
  precio_manual: null,
  ...extra,
})
const item = (key: string, precio: string, productoId = 'p1', productoPrecio = producto(), descuento = '0') => ({
  key,
  productoId,
  precioUnitarioSinIva: precio,
  descuentoPorcentaje: descuento,
  productoPrecio,
})
const proveedores = [
  { id: 'prov-a', margen_1_default: 0, margen_2_default: 0 },
  { id: 'prov-b', margen_1_default: 100, margen_2_default: 20 },
]

test('factura: costo nuevo actualiza el precio de venta', () => {
  const r = cambiosPrecioFactura([item('a', '2000')], 'factura', 'prov-a', proveedores)
  assert.deepEqual(r.get('a'), { tipo: 'actualiza', antes: 1500, despues: 2500 }) // 2420 → resto 420 → 2500
})

test('factura: mismo costo y mismo proveedor no muestra nada', () => {
  assert.equal(cambiosPrecioFactura([item('a', '1000')], 'factura', 'prov-a', proveedores).size, 0)
})

test('factura: costo distinto que redondea al mismo precio', () => {
  const r = cambiosPrecioFactura([item('a', '1001')], 'factura', 'prov-a', proveedores) // 1211,21 → 1500
  assert.deepEqual(r.get('a'), { tipo: 'sin_cambio_precio', precio: 1500 })
})

test('nota de crédito / débito y precio 0 no tocan el costo', () => {
  assert.equal(cambiosPrecioFactura([item('a', '5000')], 'nota_credito', 'prov-a', proveedores).size, 0)
  assert.equal(cambiosPrecioFactura([item('a', '5000')], 'nota_debito', 'prov-a', proveedores).size, 0)
  assert.equal(cambiosPrecioFactura([item('a', '0')], 'factura', 'prov-a', proveedores).size, 0)
})

test('producto repetido: gana la última línea', () => {
  const r = cambiosPrecioFactura([item('a', '3000'), item('b', '2000')], 'factura', 'prov-a', proveedores)
  assert.deepEqual(r.get('a'), { tipo: 'repetido' })
  assert.deepEqual(r.get('b'), { tipo: 'actualiza', antes: 1500, despues: 2500 })
})

test('proveedor distinto: márgenes default del proveedor nuevo (nunca en nota de crédito, docs/55)', () => {
  // 3000 × 2 × 1,2 × 1,21 = 8712 → resto 212 → 9000
  const r = cambiosPrecioFactura([item('a', '3000')], 'factura', 'prov-b', proveedores)
  assert.deepEqual(r.get('a'), { tipo: 'actualiza', antes: 1500, despues: 9000 })
  // NC de otro proveedor: no le toca nada al producto (antes le pasaba proveedor y márgenes).
  assert.equal(cambiosPrecioFactura([item('a', '3000')], 'nota_credito', 'prov-b', proveedores).size, 0)
})

// ── docs/34: costo null y precio manual ──────────────────────────

test('precio manual: exacto, sin redondeo, gana sobre la fórmula', () => {
  assert.deepEqual(calcularPrecio({ costo: null, margen1: 0, margen2: 0, iva: 21, precioManual: 6300 }), {
    calculado: null,
    venta: 6300,
    ajuste: 0,
    manual: true,
  })
  assert.equal(calcularPrecio({ costo: null, margen1: 0, margen2: 0, iva: 21, precioManual: '6321.55' }).venta, 6321.55)
  // Con costo y manual (estado heredado): manda el manual; el calculado se informa igual.
  const ambos = calcularPrecio({ costo: 1000, margen1: 0, margen2: 0, iva: 21, precioManual: 999 })
  assert.equal(ambos.venta, 999)
  assert.equal(ambos.calculado, 1210)
  // Manual vacío (formulario) = sin manual: fórmula.
  assert.equal(calcularPrecio({ costo: 1000, margen1: 0, margen2: 0, iva: 21, precioManual: '' }).venta, 1500)
})

test('costo null sin precio manual: sin precio calculado', () => {
  assert.deepEqual(calcularPrecio({ costo: null, margen1: 10, margen2: 0, iva: 21 }), {
    calculado: null,
    venta: 0,
    ajuste: 0,
    manual: false,
  })
})

test('precioManualConPorcentaje = redondear_precio_venta(precio × (1 + p/100))', () => {
  assert.equal(precioManualConPorcentaje(6300, 2), 6500) // 6426 → resto 426 → 6500
  assert.equal(precioManualConPorcentaje(6300, '-10'), 5500) // 5670 → resto 170 → 5500
  assert.equal(precioManualConPorcentaje(12000, '7.5'), 13000) // 12900 → 13000
  assert.equal(precioManualConPorcentaje(40, 2), 40.8) // redondeo daría 0 → queda exacto
})

test('factura sobre producto con precio manual: lo reemplaza por el calculado', () => {
  const manual = producto({ costo: null, proveedor_id: null, precio_venta: 6300, precio_manual: 6300 })
  // Proveedor nuevo (no tenía): márgenes 100/20 → 3000 × 2 × 1,2 × 1,21 = 8712 → 9000
  const r = cambiosPrecioFactura([item('a', '3000', 'p1', manual)], 'factura', 'prov-b', proveedores)
  assert.deepEqual(r.get('a'), { tipo: 'reemplaza_manual', manual: 6300, despues: 9000 })
  // Mismo proveedor, mismo costo que ya tenía: igual borra el manual (docs/34).
  const conCosto = producto({ costo: 1000, precio_venta: 999, precio_manual: 999 })
  const r2 = cambiosPrecioFactura([item('a', '1000', 'p1', conCosto)], 'factura', 'prov-a', proveedores)
  assert.deepEqual(r2.get('a'), { tipo: 'reemplaza_manual', manual: 999, despues: 1500 })
})

test('nota de crédito o precio 0 sobre producto manual: el manual sigue', () => {
  const manual = producto({ costo: null, precio_venta: 6300, precio_manual: 6300 })
  assert.equal(cambiosPrecioFactura([item('a', '3000', 'p1', manual)], 'nota_credito', 'prov-a', proveedores).size, 0)
  assert.equal(cambiosPrecioFactura([item('a', '0', 'p1', manual)], 'factura', 'prov-a', proveedores).size, 0)
  // NC de otro proveedor: tampoco cambia nada (docs/55).
  assert.equal(cambiosPrecioFactura([item('a', '3000', 'p1', manual)], 'nota_credito', 'prov-b', proveedores).size, 0)
})

// ── docs/45: el costo que pone la factura lleva el descuento de la línea ──────

test('costoConDescuento = ROUND(precio × (1 − descuento/100), 2)', () => {
  assert.equal(costoConDescuento(1000, 10), 900)
  assert.equal(costoConDescuento('1000', '0'), 1000)
  assert.equal(costoConDescuento('1000', ''), 1000) // descuento vacío del formulario = 0
  assert.equal(costoConDescuento('8182', '12.5'), 7159.25)
  assert.equal(costoConDescuento('333.33', '33.333'), 222.22) // 222,221…
  assert.equal(costoConDescuento('0.05', '50'), 0.03) // 0,025 → la mitad hacia afuera
  assert.equal(costoConDescuento(1000, 100), 0)
})

test('factura con descuento: el costo nuevo es el precio con el descuento aplicado', () => {
  // 2000 − 10 % = 1800 → 1800 × 1,21 = 2178 → resto 178 → 2000
  const r = cambiosPrecioFactura([item('a', '2000', 'p1', producto(), '10')], 'factura', 'prov-a', proveedores)
  assert.deepEqual(r.get('a'), { tipo: 'actualiza', antes: 1500, despues: 2000 })
  // 1250 − 20 % = 1000 = el costo que ya tiene: no cambia nada
  assert.equal(cambiosPrecioFactura([item('a', '1250', 'p1', producto(), '20')], 'factura', 'prov-a', proveedores).size, 0)
})

test('descuento 100 %: costo efectivo 0, no toca el costo (como precio 0)', () => {
  assert.equal(cambiosPrecioFactura([item('a', '5000', 'p1', producto(), '100')], 'factura', 'prov-a', proveedores).size, 0)
})

// ── docs/47: producto con / sin IVA ──────────────────────────────

test('calcularPrecio con IVA 21 y sin IVA (0)', () => {
  // 1000 × 2 × 1,21 = 2420 → resto 420 → 2500; sin IVA 2000 exacto
  assert.deepEqual(calcularPrecio({ costo: 1000, margen1: 100, margen2: 0, iva: 21 }), { calculado: 2420, venta: 2500, ajuste: 80, manual: false })
  assert.deepEqual(calcularPrecio({ costo: 1000, margen1: 100, margen2: 0, iva: 0 }), { calculado: 2000, venta: 2000, ajuste: 0, manual: false })
  // Con margen 2: 9900 × 2 × 1,2 = 23.760 sin IVA → 24.000; con IVA 28.749,60 → 29.000
  assert.equal(calcularPrecio({ costo: 9900, margen1: 100, margen2: 20, iva: 0 }).venta, 24000)
  assert.equal(calcularPrecio({ costo: 9900, margen1: 100, margen2: 20, iva: 21 }).venta, 29000)
})

test('precio manual: el IVA no cambia el precio', () => {
  assert.equal(calcularPrecio({ costo: null, margen1: 0, margen2: 0, iva: 0, precioManual: 22000 }).venta, 22000)
  assert.equal(calcularPrecio({ costo: null, margen1: 0, margen2: 0, iva: 21, precioManual: 22000 }).venta, 22000)
})

test('formulaPrecioVenta: con o sin IVA', () => {
  assert.equal(formulaPrecioVenta(21), 'Costo × margen 1 × margen 2 × IVA 21%')
  assert.equal(formulaPrecioVenta('21.00'), 'Costo × margen 1 × margen 2 × IVA 21%')
  assert.equal(formulaPrecioVenta(0), 'Costo × margen 1 × margen 2 sin IVA')
})

test('docs/78: mismo proveedor pero márgenes 0/0 → toma los default del proveedor', () => {
  const sinMargenes = producto({ proveedor_id: 'prov-b' })
  // 3000 × 2 × 1,2 × 1,21 = 8712 → resto 212 → 9000
  const r = cambiosPrecioFactura([item('a', '3000', 'p1', sinMargenes)], 'factura', 'prov-b', proveedores)
  assert.deepEqual(r.get('a'), { tipo: 'actualiza', antes: 1500, despues: 9000 })
  // Mismo costo: igual avisa, porque cambian los márgenes.
  const r2 = cambiosPrecioFactura([item('a', '1000', 'p1', sinMargenes)], 'factura', 'prov-b', proveedores)
  assert.equal(r2.get('a')?.tipo, 'actualiza')
  // Nota de crédito: nunca.
  assert.equal(cambiosPrecioFactura([item('a', '3000', 'p1', sinMargenes)], 'nota_credito', 'prov-b', proveedores).size, 0)
})

test('docs/78: márgenes puestos a mano y mismo proveedor → se respetan', () => {
  const libro = producto({ proveedor_id: 'prov-b', margen_1: 55, margen_2: 20 })
  // 1000 × 1,55 × 1,2 × 1,21 = 2250,6 → 2500 (mismo costo, mismos márgenes: no cambia nada)
  assert.equal(cambiosPrecioFactura([item('a', '1000', 'p1', libro)], 'factura', 'prov-b', proveedores).size, 0)
})

test('docs/80: producto solo para facturas → aviso propio, nunca cambio de precio', () => {
  const envio = producto({ costo: 0, precio_venta: 0, proveedor_id: null, no_inventariable: true })
  const r = cambiosPrecioFactura([item('a', '8264.46', 'p1', envio)], 'factura', 'prov-b', proveedores)
  assert.deepEqual(r.get('a'), { tipo: 'solo_factura' })
  assert.equal(cambiosPrecioFactura([item('a', '8264.46', 'p1', envio)], 'nota_credito', 'prov-b', proveedores).size, 0)
})
