// Exportar un listado a Excel (.xlsx) y a PDF para imprimir (docs/81) — compartido por las apps.
//
// Excel: .xlsx real (Office Open XML) armado a mano, sin dependencias: un ZIP sin compresión con las
// partes mínimas. Números, importes y fechas van como valores (se pueden sumar y ordenar en Excel),
// con formato de moneda/fecha, encabezado fijo y autofiltro.
// PDF: jsPDF (ya está en el proyecto, carga diferida), A4 apaisado, encabezado repetido en cada
// página, filas cebra y "Página N de M".

export type TipoColumna = 'texto' | 'entero' | 'numero' | 'moneda' | 'fecha'

export type ColumnaExport = {
  titulo: string
  tipo: TipoColumna
  ancho: number // en caracteres (Excel) y peso relativo (PDF)
}

export type Celda = string | number | null // fecha: 'YYYY-MM-DD' o ISO

export type TablaExport = {
  titulo: string
  subtitulo?: string // filtros aplicados, fecha, cantidad
  hoja?: string // nombre de la hoja de Excel
  columnas: ColumnaExport[]
  filas: Celda[][]
}

// ── Utilidades ────────────────────────────────────────────────────────────────────────────────

const fechaEnAR = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Argentina/Buenos_Aires',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

// 'YYYY-MM-DD' (tal cual) o un instante ISO (→ su día en hora argentina).
function diaDe(valor: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(valor) ? valor : fechaEnAR.format(new Date(valor))
}

// ¿Es una fecha ('YYYY-MM-DD' o ISO)? En una columna de fecha puede venir texto (ej. "Nunca").
function esFecha(valor: string): boolean {
  return /^\d{4}-\d{2}-\d{2}/.test(valor) && !Number.isNaN(Date.parse(valor))
}

function textoFecha(valor: string): string {
  const [a, m, d] = diaDe(valor).split('-')
  return `${d}/${m}/${a}`
}

const moneda = new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS', minimumFractionDigits: 2 })
const numero = new Intl.NumberFormat('es-AR', { maximumFractionDigits: 3 })

export function textoCelda(valor: Celda, tipo: TipoColumna): string {
  if (valor === null || valor === '') return ''
  if (tipo === 'fecha' && typeof valor === 'string') return esFecha(valor) ? textoFecha(valor) : valor
  if (typeof valor === 'number') {
    if (tipo === 'moneda') return moneda.format(valor)
    return numero.format(valor)
  }
  return valor
}

// Nombre de archivo sin caracteres raros: "Precios para revisar 2026-12-16.xlsx".
export function nombreArchivo(base: string, extension: 'xlsx' | 'pdf'): string {
  const limpio = base.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim()
  return `${limpio}.${extension}`
}

export function descargarBlob(blob: Blob, nombre: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = nombre
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

// ── ZIP (sin compresión) ──────────────────────────────────────────────────────────────────────

const TABLA_CRC = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(datos: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < datos.length; i++) c = TABLA_CRC[(c ^ datos[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

export function armarZip(archivos: { nombre: string; contenido: string }[]): Uint8Array {
  const enc = new TextEncoder()
  const partes: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  // Fecha DOS fija (1/1/2026 00:00): no importa para Excel y deja el archivo reproducible.
  const fechaDos = ((2026 - 1980) << 9) | (1 << 5) | 1
  for (const archivo of archivos) {
    const nombre = enc.encode(archivo.nombre)
    const datos = enc.encode(archivo.contenido)
    const crc = crc32(datos)
    const local = new DataView(new ArrayBuffer(30))
    local.setUint32(0, 0x04034b50, true)
    local.setUint16(4, 20, true)
    local.setUint16(6, 0x0800, true) // nombres UTF-8
    local.setUint16(8, 0, true) // sin compresión
    local.setUint16(10, 0, true)
    local.setUint16(12, fechaDos, true)
    local.setUint32(14, crc, true)
    local.setUint32(18, datos.length, true)
    local.setUint32(22, datos.length, true)
    local.setUint16(26, nombre.length, true)
    local.setUint16(28, 0, true)
    partes.push(new Uint8Array(local.buffer), nombre, datos)

    const cd = new DataView(new ArrayBuffer(46))
    cd.setUint32(0, 0x02014b50, true)
    cd.setUint16(4, 20, true)
    cd.setUint16(6, 20, true)
    cd.setUint16(8, 0x0800, true)
    cd.setUint16(10, 0, true)
    cd.setUint16(12, 0, true)
    cd.setUint16(14, fechaDos, true)
    cd.setUint32(16, crc, true)
    cd.setUint32(20, datos.length, true)
    cd.setUint32(24, datos.length, true)
    cd.setUint16(28, nombre.length, true)
    cd.setUint32(42, offset, true)
    central.push(new Uint8Array(cd.buffer), nombre)
    offset += 30 + nombre.length + datos.length
  }
  const tamCentral = central.reduce((acc, p) => acc + p.length, 0)
  const fin = new DataView(new ArrayBuffer(22))
  fin.setUint32(0, 0x06054b50, true)
  fin.setUint16(8, archivos.length, true)
  fin.setUint16(10, archivos.length, true)
  fin.setUint32(12, tamCentral, true)
  fin.setUint32(16, offset, true)
  const todo = [...partes, ...central, new Uint8Array(fin.buffer)]
  const salida = new Uint8Array(todo.reduce((acc, p) => acc + p.length, 0))
  let pos = 0
  for (const p of todo) {
    salida.set(p, pos)
    pos += p.length
  }
  return salida
}

// ── XLSX ──────────────────────────────────────────────────────────────────────────────────────

function xml(texto: string): string {
  return texto
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    // Caracteres de control no permitidos en XML 1.0.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
}

function letraColumna(i: number): string {
  let s = ''
  let n = i + 1
  while (n > 0) {
    const r = (n - 1) % 26
    s = String.fromCharCode(65 + r) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}

// Día → número de serie de Excel (días desde 30/12/1899).
function serialExcel(valor: string): number {
  const [a, m, d] = diaDe(valor).split('-').map(Number)
  return Math.round((Date.UTC(a, m - 1, d) - Date.UTC(1899, 11, 30)) / 86_400_000)
}

// Estilos (cellXfs): 0 normal · 1 título · 2 subtítulo · 3 encabezado · 4 entero · 5 número ·
// 6 moneda · 7 fecha · 8 texto con salto de línea.
const ESTILO: Record<TipoColumna, number> = { texto: 8, entero: 4, numero: 5, moneda: 6, fecha: 7 }

const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="3"><numFmt numFmtId="164" formatCode="&quot;$&quot;\\ #,##0.00"/><numFmt numFmtId="165" formatCode="dd/mm/yyyy"/><numFmt numFmtId="166" formatCode="#,##0.###"/></numFmts>
<fonts count="4"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="14"/><name val="Calibri"/></font><font><i/><sz val="10"/><color rgb="FF6B6570"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FF163F3F"/><name val="Calibri"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE3F5F5"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left/><right/><top/><bottom style="thin"><color rgb="FF237878"/></bottom><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="9">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="3" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment wrapText="1" vertical="center"/></xf>
<xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top"/></xf>
<xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top"/></xf>
<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top"/></xf>
<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="left" vertical="top"/></xf>
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`

export function armarXlsx(tabla: TablaExport): Uint8Array {
  const { columnas, filas } = tabla
  const ultimaCol = letraColumna(columnas.length - 1)
  const filasXml: string[] = []
  const celdaTexto = (ref: string, texto: string, estilo: number) =>
    `<c r="${ref}" t="inlineStr" s="${estilo}"><is><t xml:space="preserve">${xml(texto)}</t></is></c>`

  // Fila 1: título · fila 2: subtítulo · fila 3: vacía · fila 4: encabezados · desde la 5: datos.
  filasXml.push(`<row r="1">${celdaTexto('A1', tabla.titulo, 1)}</row>`)
  if (tabla.subtitulo) filasXml.push(`<row r="2">${celdaTexto('A2', tabla.subtitulo, 2)}</row>`)
  const FILA_ENCABEZADO = 4
  filasXml.push(
    `<row r="${FILA_ENCABEZADO}">${columnas
      .map((c, i) => celdaTexto(`${letraColumna(i)}${FILA_ENCABEZADO}`, c.titulo, 3))
      .join('')}</row>`,
  )
  filas.forEach((fila, f) => {
    const r = FILA_ENCABEZADO + 1 + f
    const celdas = columnas
      .map((col, i) => {
        const valor = fila[i]
        const ref = `${letraColumna(i)}${r}`
        if (valor === null || valor === undefined || valor === '') return ''
        if (col.tipo === 'fecha' && typeof valor === 'string' && esFecha(valor)) {
          return `<c r="${ref}" s="7"><v>${serialExcel(valor)}</v></c>`
        }
        if (typeof valor === 'number' && col.tipo !== 'texto') {
          return Number.isFinite(valor) ? `<c r="${ref}" s="${ESTILO[col.tipo]}"><v>${valor}</v></c>` : ''
        }
        return celdaTexto(ref, String(valor), 8)
      })
      .join('')
    filasXml.push(`<row r="${r}">${celdas}</row>`)
  })
  const ultimaFila = FILA_ENCABEZADO + Math.max(filas.length, 1)

  const hoja = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheetViews><sheetView workbookViewId="0"><pane ySplit="${FILA_ENCABEZADO}" topLeftCell="A${FILA_ENCABEZADO + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
<cols>${columnas.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${Math.max(6, c.ancho)}" customWidth="1"/>`).join('')}</cols>
<sheetData>${filasXml.join('')}</sheetData>
<autoFilter ref="A${FILA_ENCABEZADO}:${ultimaCol}${ultimaFila}"/>
<pageSetup orientation="landscape" paperSize="9" fitToWidth="1" fitToHeight="0"/>
</worksheet>`

  const nombreHoja = xml((tabla.hoja ?? 'Listado').replace(/[\\/?*[\]:]/g, ' ').slice(0, 31))
  const libro = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets><sheet name="${nombreHoja}" sheetId="1" r:id="rId1"/></sheets>
<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">'${nombreHoja.replace(/'/g, "''")}'!$A$${FILA_ENCABEZADO}:$${ultimaCol}$${ultimaFila}</definedName><definedName name="_xlnm.Print_Titles" localSheetId="0">'${nombreHoja.replace(/'/g, "''")}'!$${FILA_ENCABEZADO}:$${FILA_ENCABEZADO}</definedName></definedNames>
</workbook>`

  return armarZip([
    {
      nombre: '[Content_Types].xml',
      contenido: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`,
    },
    {
      nombre: '_rels/.rels',
      contenido: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    },
    { nombre: 'xl/workbook.xml', contenido: libro },
    {
      nombre: 'xl/_rels/workbook.xml.rels',
      contenido: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    },
    { nombre: 'xl/worksheets/sheet1.xml', contenido: hoja },
    { nombre: 'xl/styles.xml', contenido: STYLES_XML },
  ])
}

export function descargarXlsx(tabla: TablaExport, nombre: string) {
  const datos = armarXlsx(tabla)
  descargarBlob(
    new Blob([datos as BlobPart], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
    nombreArchivo(nombre, 'xlsx'),
  )
}

// ── PDF ───────────────────────────────────────────────────────────────────────────────────────

const PAGINA = { ancho: 297, alto: 210, margen: 10 } // A4 apaisado, mm
const LINEA_MM = 3.6 // alto de renglón a 8.5 pt

// helvetica de jsPDF usa WinAnsi: los caracteres fuera de esa tabla salen como basura.
function paraPdf(texto: string): string {
  return texto.replace(/[→]/g, '->').replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/[—–]/g, '-')
}

export async function generarPdfTabla(tabla: TablaExport) {
  const { jsPDF } = await import('jspdf')
  const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' })
  const { columnas, filas } = tabla
  const anchoUtil = PAGINA.ancho - PAGINA.margen * 2
  const pesoTotal = columnas.reduce((acc, c) => acc + c.ancho, 0)
  const anchos = columnas.map((c) => (c.ancho / pesoTotal) * anchoUtil)
  const xs = anchos.map((_, i) => PAGINA.margen + anchos.slice(0, i).reduce((acc, a) => acc + a, 0))
  const PAD = 1.2
  const derecha = (t: TipoColumna) => t !== 'texto' && t !== 'fecha'

  let y = PAGINA.margen

  function encabezado() {
    doc.setFont('helvetica', 'bold')
    doc.setFontSize(8)
    const lineas = columnas.map((c, i) => doc.splitTextToSize(paraPdf(c.titulo), anchos[i] - PAD * 2) as string[])
    const alto = Math.max(...lineas.map((l) => l.length)) * 3.4 + 2.4
    doc.setFillColor(227, 245, 245)
    doc.rect(PAGINA.margen, y, anchoUtil, alto, 'F')
    doc.setTextColor(22, 63, 63)
    lineas.forEach((l, i) => {
      const x = derecha(columnas[i].tipo) ? xs[i] + anchos[i] - PAD : xs[i] + PAD
      doc.text(l, x, y + 3.6, { align: derecha(columnas[i].tipo) ? 'right' : 'left' })
    })
    doc.setDrawColor(35, 120, 120)
    doc.line(PAGINA.margen, y + alto, PAGINA.margen + anchoUtil, y + alto)
    y += alto + 0.6
    doc.setTextColor(36, 36, 43)
  }

  // Título y subtítulo, solo en la primera página.
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(14)
  doc.setTextColor(22, 63, 63)
  doc.text(paraPdf(tabla.titulo), PAGINA.margen, y + 5)
  y += 8
  if (tabla.subtitulo) {
    doc.setFont('helvetica', 'normal')
    doc.setFontSize(9)
    doc.setTextColor(107, 101, 112)
    const sub = doc.splitTextToSize(paraPdf(tabla.subtitulo), anchoUtil) as string[]
    doc.text(sub, PAGINA.margen, y + 3)
    y += sub.length * 4 + 2
  }
  encabezado()

  doc.setFont('helvetica', 'normal')
  doc.setFontSize(8.5)
  filas.forEach((fila, f) => {
    // Los números, importes y fechas van en un solo renglón (partidos no se leen); el texto se parte.
    const lineas = columnas.map((c, i) => {
      const texto = paraPdf(textoCelda(fila[i] ?? null, c.tipo))
      return c.tipo === 'texto' ? (doc.splitTextToSize(texto, anchos[i] - PAD * 2) as string[]) : [texto]
    })
    const alto = Math.max(1, ...lineas.map((l) => l.length)) * LINEA_MM + 2
    if (y + alto > PAGINA.alto - PAGINA.margen - 6) {
      doc.addPage()
      y = PAGINA.margen
      encabezado()
      doc.setFont('helvetica', 'normal')
      doc.setFontSize(8.5)
    }
    if (f % 2 === 1) {
      doc.setFillColor(246, 248, 248)
      doc.rect(PAGINA.margen, y, anchoUtil, alto, 'F')
    }
    lineas.forEach((l, i) => {
      if (l.length === 0 || (l.length === 1 && l[0] === '')) return
      const x = derecha(columnas[i].tipo) ? xs[i] + anchos[i] - PAD : xs[i] + PAD
      doc.text(l, x, y + 3.4, { align: derecha(columnas[i].tipo) ? 'right' : 'left' })
    })
    doc.setDrawColor(220, 224, 226)
    doc.line(PAGINA.margen, y + alto, PAGINA.margen + anchoUtil, y + alto)
    y += alto
  })

  const total = doc.getNumberOfPages()
  doc.setFont('helvetica', 'normal')
  doc.setFontSize(8)
  doc.setTextColor(107, 101, 112)
  for (let p = 1; p <= total; p++) {
    doc.setPage(p)
    doc.text(paraPdf(tabla.titulo), PAGINA.margen, PAGINA.alto - 5)
    doc.text(`Página ${p} de ${total}`, PAGINA.ancho - PAGINA.margen, PAGINA.alto - 5, { align: 'right' })
  }
  return doc
}

export async function descargarPdfTabla(tabla: TablaExport, nombre: string) {
  const doc = await generarPdfTabla(tabla)
  doc.save(nombreArchivo(nombre, 'pdf'))
}
