// node --test packages/shared/tests  (npm test desde la raíz)
// Exportación de listados (docs/81): el .xlsx es un ZIP válido con las partes y valores esperados.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { armarXlsx, nombreArchivo, textoCelda } from '../lib/exportarTabla.ts'

function partesZip(zip: Uint8Array): Map<string, string> {
  // Recorre los encabezados locales (sin compresión).
  const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
  const dec = new TextDecoder()
  const partes = new Map<string, string>()
  let pos = 0
  while (dv.getUint32(pos, true) === 0x04034b50) {
    const tam = dv.getUint32(pos + 18, true)
    const largoNombre = dv.getUint16(pos + 26, true)
    const nombre = dec.decode(zip.subarray(pos + 30, pos + 30 + largoNombre))
    const inicio = pos + 30 + largoNombre
    partes.set(nombre, dec.decode(zip.subarray(inicio, inicio + tam)))
    pos = inicio + tam
  }
  return partes
}

test('xlsx: partes, texto escapado, números, moneda y fechas como valores', () => {
  const zip = armarXlsx({
    titulo: 'Precios para revisar',
    subtitulo: 'Quietos · 45 días',
    hoja: 'Liquidar',
    columnas: [
      { titulo: 'Producto', tipo: 'texto', ancho: 30 },
      { titulo: 'Stock', tipo: 'entero', ancho: 8 },
      { titulo: 'Precio', tipo: 'moneda', ancho: 12 },
      { titulo: 'Última venta', tipo: 'fecha', ancho: 12 },
    ],
    filas: [
      ['PELOTA <N°5> & CÍA', 3, 1234.5, '2026-11-01'],
      ['SIN VENTA', 1, 100, null],
      ['NUNCA VENDIDO', 2, 50, 'Nunca'],
    ],
  })
  const partes = partesZip(zip)
  assert.deepEqual([...partes.keys()].sort(), [
    '[Content_Types].xml',
    '_rels/.rels',
    'xl/_rels/workbook.xml.rels',
    'xl/styles.xml',
    'xl/workbook.xml',
    'xl/worksheets/sheet1.xml',
  ])
  const hoja = partes.get('xl/worksheets/sheet1.xml')!
  assert.match(hoja, /PELOTA &lt;N°5&gt; &amp; CÍA/)
  assert.match(hoja, /<c r="B5" s="4"><v>3<\/v><\/c>/)
  assert.match(hoja, /<c r="C5" s="6"><v>1234.5<\/v><\/c>/)
  assert.match(hoja, /<c r="D5" s="7"><v>46327<\/v><\/c>/) // 01/11/2026
  assert.ok(!hoja.includes('r="D6"'), 'celda vacía omitida')
  assert.match(hoja, /<c r="D7" t="inlineStr" s="8"><is><t xml:space="preserve">Nunca<\/t><\/is><\/c>/) // texto en columna de fecha
  assert.match(hoja, /<autoFilter ref="A4:D7"\/>/)
  assert.match(partes.get('xl/workbook.xml')!, /<sheet name="Liquidar"/)
})

test('textoCelda y nombreArchivo', () => {
  assert.equal(textoCelda('2026-11-01', 'fecha'), '01/11/2026')
  assert.equal(textoCelda('2026-11-01T02:00:00Z', 'fecha'), '31/10/2026') // hora argentina
  assert.equal(textoCelda('Nunca', 'fecha'), 'Nunca')
  assert.equal(textoCelda(null, 'moneda'), '')
  assert.equal(textoCelda(1500, 'entero'), '1.500')
  assert.equal(nombreArchivo('Precios: revisar / liquidar', 'xlsx'), 'Precios revisar liquidar.xlsx')
})
