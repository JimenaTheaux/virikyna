// node --test packages/shared/tests  (npm test desde la raíz)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  aAlicuotaIvaCompra,
  alicuotaComunItems,
  alicuotaDefault,
  alicuotaParaProducto,
  calcularTotalesFacturaCompra,
  etiquetaAlicuotaIva,
  ivaDeCompra,
} from '../lib/totalesCompra.ts'

const item = (cantidad: string, precio: string, descuento = '0', descripcion = 'X') => ({
  key: crypto.randomUUID(),
  productoId: null,
  descripcion,
  cantidad,
  precioUnitarioSinIva: precio,
  descuentoPorcentaje: descuento,
  ubicacion: 'local' as const,
})

test('alicuotaDefault: 21 en factura, ND y NC; exento en cupón, remito y presupuesto', () => {
  assert.equal(alicuotaDefault('factura'), 21)
  assert.equal(alicuotaDefault('nota_debito'), 21)
  assert.equal(alicuotaDefault('nota_credito'), 21)
  assert.equal(alicuotaDefault('cupon'), 0)
  assert.equal(alicuotaDefault('remito'), 0)
  assert.equal(alicuotaDefault('presupuesto'), 0)
})

test('totales con 21 %: mismos números que el RPC (docs/45, casos 1 y 7)', () => {
  assert.deepEqual(calcularTotalesFacturaCompra([item('2', '500')], 21), {
    subtotalSinIva: 1000,
    descuento: 0,
    netoGravado: 1000,
    netoExento: 0,
    iva: 210,
    ajuste: 0,
    total: 1210,
    saldoPendiente: 1210,
  })
  const conDescuento = calcularTotalesFacturaCompra([item('2', '1000', '10')], 21)
  assert.equal(conDescuento.subtotalSinIva, 1800)
  assert.equal(conDescuento.descuento, 200)
  assert.equal(conDescuento.iva, 378)
  assert.equal(conDescuento.total, 2178)
})

test('totales exentos: IVA 0 y total = subtotal', () => {
  const r = calcularTotalesFacturaCompra([item('24', '8182')], 0)
  assert.equal(r.subtotalSinIva, 196368)
  assert.equal(r.iva, 0)
  assert.equal(r.total, 196368)
  assert.equal(r.saldoPendiente, 196368)
})

test('el cupón de la auditoría (G): 196.368 con 21 % daba 237.605,28', () => {
  assert.equal(calcularTotalesFacturaCompra([item('24', '8182')], 21).total, 237605.28)
})

test('ítems en blanco no suman', () => {
  const r = calcularTotalesFacturaCompra([item('2', '500'), item('1', '999', '0', '  ')], 21)
  assert.equal(r.subtotalSinIva, 1000)
})

test('ajuste por redondeo (docs/71): fuera del IVA, se suma al final, con signo', () => {
  // Mismos números que el T1 de docs/71: 100,01 + IVA 21,00 − 0,02 = 120,99.
  const r = calcularTotalesFacturaCompra([item('1', '100.01')], 21, '-0.02')
  assert.equal(r.iva, 21)
  assert.equal(r.ajuste, -0.02)
  assert.equal(r.total, 120.99)
  assert.equal(r.saldoPendiente, 120.99)
  assert.equal(calcularTotalesFacturaCompra([item('1', '100')], 0, 0.05).total, 100.05)
  // Vacío o inválido (MONTO_INVALIDO) no suma.
  assert.equal(calcularTotalesFacturaCompra([item('1', '100')], 0, '').total, 100)
  assert.equal(calcularTotalesFacturaCompra([item('1', '100')], 0, 'monto-invalido').total, 100)
})

test('subtotal = suma de líneas redondeadas (igual que el RPC desde docs/71, D5)', () => {
  // Dos líneas de 1,005: cada una 1,01 → 2,02 (sin redondear por línea daba 2,01).
  assert.equal(calcularTotalesFacturaCompra([item('1', '1.005'), item('1', '1.005')], 0).total, 2.02)
})

test('ivaDeCompra redondea a centavos', () => {
  assert.equal(ivaDeCompra(100.05, 21), 21.01) // 21,0105
  assert.equal(ivaDeCompra(100.05, 0), 0)
})

test('etiquetas y lectura de la base', () => {
  assert.equal(etiquetaAlicuotaIva(21), 'IVA (21%)')
  assert.equal(etiquetaAlicuotaIva('21.00'), 'IVA (21%)')
  assert.equal(etiquetaAlicuotaIva(0), 'Exento')
  assert.equal(etiquetaAlicuotaIva('0.00'), 'Exento')
  assert.equal(aAlicuotaIvaCompra('0.00'), 0)
  assert.equal(aAlicuotaIvaCompra('21.00'), 21)
})

// docs/79: IVA por ítem. Mismos números que docs/79b (T1): 1000 con IVA + 2 × 500 exento +
// 333,33 − 10 % con IVA (300,00) → sin IVA 2300, neto gravado 1300, IVA 273, total 2573.
const conIva = (it: ReturnType<typeof item>, ivaAlicuota: 21 | 0) => ({ ...it, ivaAlicuota })

test('docs/79: factura mixta, IVA sobre el neto gravado (igual que el RPC)', () => {
  const items = [conIva(item('1', '1000'), 21), conIva(item('2', '500'), 0), conIva(item('1', '333.33', '10'), 21)]
  const r = calcularTotalesFacturaCompra(items, 21)
  assert.equal(r.subtotalSinIva, 2300)
  assert.equal(r.netoGravado, 1300)
  assert.equal(r.netoExento, 1000)
  assert.equal(r.iva, 273)
  assert.equal(r.total, 2573)
  // El comprobante en exento no pisa las filas que tienen la suya.
  assert.equal(calcularTotalesFacturaCompra(items, 0).iva, 273)
})

test('docs/79: filas sin alícuota propia usan la del comprobante (borradores viejos)', () => {
  assert.equal(calcularTotalesFacturaCompra([item('2', '500')], 21).iva, 210)
  assert.equal(calcularTotalesFacturaCompra([item('2', '500')], 0).iva, 0)
  assert.equal(calcularTotalesFacturaCompra([item('2', '500'), conIva(item('1', '100'), 21)], 0).iva, 21)
})

test('docs/79: todo en una alícuota da lo mismo que antes', () => {
  const items = [conIva(item('3', '123.45'), 21), conIva(item('1', '999.99'), 21)]
  const r = calcularTotalesFacturaCompra(items, 21)
  assert.equal(r.iva, ivaDeCompra(r.subtotalSinIva, 21)) // 1370,34 → 287,77 (docs/79b T3)
  assert.equal(r.iva, 287.77)
})

test('docs/79: alicuotaComunItems → valor común o null (Mixto); filas en blanco no cuentan', () => {
  assert.equal(alicuotaComunItems([conIva(item('1', '1'), 21), conIva(item('1', '1'), 21)], 0), 21)
  assert.equal(alicuotaComunItems([conIva(item('1', '1'), 21), conIva(item('1', '1'), 0)], 21), null)
  assert.equal(alicuotaComunItems([conIva(item('1', '1'), 21), conIva(item('1', '1', '0', ' '), 0)], 21), 21)
  assert.equal(alicuotaComunItems([], 0), 0)
  assert.equal(alicuotaComunItems([item('1', '1')], 21), 21)
})

test('docs/79: producto que no lleva IVA arranca exento; el resto, con la del comprobante', () => {
  assert.equal(alicuotaParaProducto(0, 21), 0)
  assert.equal(alicuotaParaProducto(21, 21), 21)
  assert.equal(alicuotaParaProducto(21, 0), 0)
  assert.equal(alicuotaParaProducto(null, 21), 21)
  assert.equal(alicuotaParaProducto(undefined, 21), 21)
})
