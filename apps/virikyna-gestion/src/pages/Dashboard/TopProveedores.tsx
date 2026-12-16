import { useId, useState } from 'react'
import {
  Abrev,
  CLASE_PROVEEDOR,
  formatCantidad,
  formatCurrency,
  Tendencia,
  ToggleMedida,
  type Medida,
  type VentaPorProducto,
} from '@virikyna/shared'

const TOP = 10
const TOP_CORTO = 5

type FilaProveedor = {
  id: string
  nombre: string
  productos: number
  unidades: number
  importe: number
  unidadesAnterior: number
  importeAnterior: number
}

// Suma por proveedor lo que trajo dashboard_ventas_por_producto (docs/81: el proveedor ACTUAL de cada
// producto). Los productos sin proveedor no entran (decisión de la dueña): por eso no se muestra un
// "% del total", que engañaría.
export function agruparPorProveedor(filas: VentaPorProducto[]): FilaProveedor[] {
  const porProveedor = new Map<string, FilaProveedor>()
  for (const f of filas) {
    if (!f.proveedorId || !f.proveedor) continue
    const fila = porProveedor.get(f.proveedorId) ?? {
      id: f.proveedorId,
      nombre: f.proveedor,
      productos: 0,
      unidades: 0,
      importe: 0,
      unidadesAnterior: 0,
      importeAnterior: 0,
    }
    if (f.unidades > 0) fila.productos += 1
    fila.unidades += f.unidades
    fila.importe += f.importe
    fila.unidadesAnterior += f.unidadesAnterior
    fila.importeAnterior += f.importeAnterior
    porProveedor.set(f.proveedorId, fila)
  }
  return [...porProveedor.values()]
}

const valor = (f: FilaProveedor, medida: Medida) => (medida === 'unidades' ? f.unidades : f.importe)

// Top de proveedores del período, mismo formato que Top productos (5, "Ver top 10", tendencia).
export function TopProveedores({
  filas,
  medida,
  onMedida,
  comparacion,
}: {
  filas: VentaPorProducto[]
  medida: Medida
  onMedida: (m: Medida) => void
  comparacion: string
}) {
  const [verDiez, setVerDiez] = useState(false)
  const idTitulo = useId()
  const ordenadas = agruparPorProveedor(filas)
    .filter((f) => valor(f, medida) > 0)
    .sort((a, b) => valor(b, medida) - valor(a, medida) || a.nombre.localeCompare(b.nombre, 'es'))
  const cuantos = verDiez ? TOP : TOP_CORTO
  const top = ordenadas.slice(0, cuantos)
  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-lg bg-surface p-4 shadow-sm">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 id={idTitulo} className="font-sans text-label-bold uppercase text-ink-soft">
            Top {cuantos} proveedores
          </h2>
          <p className="truncate font-sans text-label-md text-ink-soft">
            Productos con proveedor cargado · tendencia vs. {comparacion}
          </p>
        </div>
        <ToggleMedida medida={medida} onChange={onMedida} />
      </div>
      {top.length === 0 ? (
        <p className="py-2 font-sans text-body-md text-ink-soft">Sin ventas de productos con proveedor en el período.</p>
      ) : (
        <table aria-labelledby={idTitulo} className="w-full table-fixed text-left font-sans text-table-row">
          <colgroup>
            <col className="w-7" />
            <col />
            <col className="w-[4.5rem]" />
            <col className="w-16" />
            <col className="w-[7.5rem]" />
            <col className="w-[4.5rem]" />
          </colgroup>
          <thead>
            <tr className="bg-accent-light text-table-head uppercase text-accent-dark">
              <th scope="col" className="px-2 py-2">
                <Abrev corto="#" largo="Puesto" />
              </th>
              <th scope="col" className="px-2 py-2">Proveedor</th>
              <th scope="col" className="px-2 py-2 text-right">
                <Abrev corto="Prod." largo="Productos distintos vendidos" />
              </th>
              <th scope="col" className="px-2 py-2 text-right">
                <Abrev corto="Unid." largo="Unidades" />
              </th>
              <th scope="col" className="px-2 py-2 text-right">Importe</th>
              <th scope="col" className="px-2 py-2 text-right">
                <span className="sr-only">Tendencia</span>
                <span aria-hidden="true">±</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {top.map((f, i) => (
              <tr key={f.id} className="border-b border-table-divider last:border-0 even:bg-table-row-alt">
                <td className="px-2 py-1 text-ink-soft">{i + 1}</td>
                <td className={`truncate px-2 py-1 ${CLASE_PROVEEDOR}`} title={f.nombre}>
                  {f.nombre}
                </td>
                <td className="px-2 py-1 text-right text-ink-soft">{f.productos}</td>
                <td className={`px-2 py-1 text-right ${medida === 'unidades' ? 'font-semibold text-ink' : 'text-ink-soft'}`}>
                  {formatCantidad(f.unidades)}
                </td>
                <td className={`whitespace-nowrap px-2 py-1 text-right ${medida === 'importe' ? 'font-semibold text-ink' : 'text-ink-soft'}`}>
                  {formatCurrency(f.importe)}
                </td>
                <td className="px-2 py-1 text-right">
                  <Tendencia
                    actual={valor(f, medida)}
                    anterior={medida === 'unidades' ? f.unidadesAnterior : f.importeAnterior}
                    medida={medida}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {ordenadas.length > TOP_CORTO && (
        <button
          type="button"
          aria-expanded={verDiez}
          onClick={() => setVerDiez((v) => !v)}
          className="self-start rounded px-2 py-0.5 font-sans text-label-md font-semibold text-accent-dark hover:bg-accent-light"
        >
          {verDiez ? `Ver top ${TOP_CORTO}` : `Ver top ${TOP}`}
        </button>
      )}
    </div>
  )
}
