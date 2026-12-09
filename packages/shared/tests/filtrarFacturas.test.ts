// Buscador del listado de facturas de compra (proveedor o número).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { filtrarFacturasCompra } from '../lib/facturasCompra.ts'

const f = (prov: string, pv: string | null, num: string | null) => ({ proveedor: { razon_social: prov }, punto_venta: pv, numero_comprobante: num })
const lista = [f('DISTRIBUIDORA BLUMEN S.A.', '0003', '00012345'), f('FAYDI', null, 'R-778'), f('LIBRERÍA ÑANDÚ', '0001', null)]
const nombres = (q: string) => filtrarFacturasCompra(lista, q).map((x) => x.proveedor.razon_social)

test('vacío devuelve todo', () => assert.equal(filtrarFacturasCompra(lista, '  ').length, 3))
test('por proveedor, sin acentos ni mayúsculas', () => {
  assert.deepEqual(nombres('blumen'), ['DISTRIBUIDORA BLUMEN S.A.'])
  assert.deepEqual(nombres('libreria ñandu'), ['LIBRERÍA ÑANDÚ'])
})
test('por número: parcial, sin ceros ni guiones', () => {
  assert.deepEqual(nombres('12345'), ['DISTRIBUIDORA BLUMEN S.A.'])
  assert.deepEqual(nombres('0003-00012345'), ['DISTRIBUIDORA BLUMEN S.A.'])
  assert.deepEqual(nombres('r778'), ['FAYDI'])
  assert.deepEqual(nombres('999'), [])
})
