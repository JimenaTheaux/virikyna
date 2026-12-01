import { useEffect, useState } from 'react'
import type { Egreso, OrigenEgreso } from '@virikyna/shared'
import {
  descripcionSinCategoria,
  formatCurrency,
  formatFechaCorta,
  friendlyError,
  nombresPorId,
  proveedoresPorPago,
} from '@virikyna/shared'
import { supabase } from '../../lib/supabaseClient'
import { CATEGORIA_EGRESO_LABEL, FORMA_PAGO_EGRESO_LABEL, ORIGEN_EGRESO_LABEL } from '../../lib/caja'
import type { EgresoConUsuario } from './types'

const LIMITE = 200

type OrigenFiltro = 'todos' | OrigenEgreso

// Una sola tabla para egresos de Gestión (origen='general') y de turno cargados desde Virikyna
// Local (origen='turno') — el filtro de origen alcanza para aislar una fuente, no hace falta
// duplicar el componente (docs/04_modulos_y_funciones.md, módulo Egresos).
export function HistorialEgresosTab() {
  const [filas, setFilas] = useState<EgresoConUsuario[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [origenFiltro, setOrigenFiltro] = useState<OrigenFiltro>('todos')
  const [fechaDesde, setFechaDesde] = useState('')
  const [fechaHasta, setFechaHasta] = useState('')

  async function cargar() {
    setLoading(true)
    setError(null)

    // Filtra por `fecha` (la fecha real del egreso, editable), no por `created_at` (cuándo se
    // cargó en el sistema) — así un egreso backdateado aparece en el rango que corresponde.
    let query = supabase
      .from('egresos')
      .select('*, cuenta:cuentas(nombre)') // docs/77: de qué cuenta salió la transferencia
      .order('fecha', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(LIMITE)

    if (origenFiltro !== 'todos') query = query.eq('origen', origenFiltro)
    if (fechaDesde) query = query.gte('fecha', fechaDesde)
    if (fechaHasta) query = query.lte('fecha', fechaHasta)

    const { data, error: dbError } = await query
    if (dbError) {
      setError(friendlyError(dbError))
      setLoading(false)
      return
    }

    const filasSinUsuario = (data ?? []) as unknown as (Egreso & { cuenta: { nombre: string } | null })[]
    const [nombrePorUsuario, proveedorPorPago] = await Promise.all([
      nombresPorId(
        supabase,
        filasSinUsuario.map((f) => f.usuario_id),
      ),
      proveedoresPorPago(
        supabase,
        // docs/76: también los sueldos (pago a una dueña o empleada) vienen de un pago a proveedor.
        filasSinUsuario.filter((f) => f.pago_proveedor_id).map((f) => f.pago_proveedor_id),
      ),
    ])
    setFilas(
      filasSinUsuario.map((f) => ({
        ...f,
        usuario: nombrePorUsuario.has(f.usuario_id) ? { nombre: nombrePorUsuario.get(f.usuario_id)! } : null,
        proveedorNombre:
          f.pago_proveedor_id ? proveedorPorPago.get(f.pago_proveedor_id) ?? null : null,
      })),
    )
    setLoading(false)
  }

  useEffect(() => {
    cargar()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [origenFiltro, fechaDesde, fechaHasta])

  return (
    <div className="flex flex-col gap-stack-md">
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1">
          <span className="font-sans text-label-md text-ink-soft">Origen</span>
          <select
            value={origenFiltro}
            onChange={(e) => setOrigenFiltro(e.target.value as OrigenFiltro)}
            className="rounded border border-line bg-surface px-3 py-2 font-sans text-body-md text-ink outline-none focus:border-accent"
          >
            <option value="todos">Todos</option>
            <option value="general">{ORIGEN_EGRESO_LABEL.general}</option>
            <option value="turno">{ORIGEN_EGRESO_LABEL.turno}</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-sans text-label-md text-ink-soft">Desde</span>
          <input
            type="date"
            value={fechaDesde}
            onChange={(e) => setFechaDesde(e.target.value)}
            className="rounded border border-line bg-surface px-3 py-2 font-sans text-body-md text-ink outline-none focus:border-accent"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-sans text-label-md text-ink-soft">Hasta</span>
          <input
            type="date"
            value={fechaHasta}
            onChange={(e) => setFechaHasta(e.target.value)}
            className="rounded border border-line bg-surface px-3 py-2 font-sans text-body-md text-ink outline-none focus:border-accent"
          />
        </label>
      </div>

      {error && <p className="rounded bg-error/10 px-4 py-3 font-sans text-body-md text-error">{error}</p>}

      <div className="flex-1 overflow-auto rounded-xl shadow-sm">
        <table className="w-full text-left font-sans text-table-row">
          <thead>
            <tr className="bg-accent-light text-table-head uppercase text-accent-dark">
              <th className="min-w-[100px] whitespace-nowrap px-3 py-2.5">Fecha</th>
              <th className="whitespace-nowrap px-3 py-2.5">Categoría</th>
              <th className="whitespace-nowrap px-3 py-2.5 text-right">Monto</th>
              <th className="whitespace-nowrap px-3 py-2.5">Forma de pago</th>
              <th className="whitespace-nowrap px-3 py-2.5">Proveedor</th>
              <th className="whitespace-nowrap px-3 py-2.5">Origen</th>
              <th className="whitespace-nowrap px-3 py-2.5">Usuario</th>
              <th className="whitespace-nowrap px-3 py-2.5">Descripción</th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr>
                <td className="px-4 py-4 text-ink-soft" colSpan={8}>
                  Cargando...
                </td>
              </tr>
            )}
            {!loading && filas.length === 0 && (
              <tr>
                <td className="px-4 py-4 text-ink-soft" colSpan={8}>
                  No hay egresos para este filtro.
                </td>
              </tr>
            )}
            {filas.map((fila) => (
              <tr key={fila.id} className="border-b border-table-divider last:border-0 even:bg-table-row-alt">
                <td className="whitespace-nowrap px-3 py-3 text-ink-soft">{formatFechaCorta(fila.fecha)}</td>
                <td className="whitespace-nowrap px-3 py-3 text-ink">{CATEGORIA_EGRESO_LABEL[fila.categoria]}</td>
                <td className="px-3 py-3 text-right font-semibold text-error">{formatCurrency(-fila.monto)}</td>
                <td className="px-3 py-3 text-ink-soft">
                  {FORMA_PAGO_EGRESO_LABEL[fila.forma_pago]}
                  {fila.cuenta?.nombre && <span className="block">{fila.cuenta.nombre}</span>}
                </td>
                <td className="px-3 py-3 uppercase text-ink-soft">{fila.proveedorNombre ?? '—'}</td>
                <td className="px-3 py-3">
                  <span
                    className={
                      fila.origen === 'turno'
                        ? 'rounded-[6px] bg-accent px-2 py-0.5 font-sans text-table-row font-semibold text-white'
                        : 'rounded-[6px] bg-badge-neutral-bg px-2 py-0.5 font-sans text-table-row font-semibold text-ink-soft'
                    }
                  >
                    {ORIGEN_EGRESO_LABEL[fila.origen]}
                  </span>
                </td>
                <td className="px-3 py-3 text-ink-soft">{fila.usuario?.nombre ?? '—'}</td>
                <td className="px-3 py-3 text-ink-soft">
                  {descripcionSinCategoria(fila.descripcion, CATEGORIA_EGRESO_LABEL[fila.categoria]) ?? '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {filas.length === LIMITE && (
        <p className="font-sans text-label-md text-ink-soft">
          Mostrando los últimos {LIMITE} egresos — usá los filtros para acotar la búsqueda.
        </p>
      )}
    </div>
  )
}
