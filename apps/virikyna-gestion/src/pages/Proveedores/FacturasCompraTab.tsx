import { useEffect, useMemo, useState } from 'react'
import { Copy, Eye } from 'lucide-react'
import type { FacturaCompraSaldo, PayloadBorradorFactura, Proveedor } from '@virikyna/shared'
import {
  etiquetaComprobanteCompra,
  filtrarFacturasCompra,
  formatCurrency,
  RowActionsMenu,
  formatFechaCorta,
  friendlyError,
  EstadoBadge,
  ChipTipoCompra,
  TIPO_COMPROBANTE_COMPRA_LABEL as TIPO_LABEL,
  ListaBorradores,
  useBorradores,
} from '@virikyna/shared'
import { useAlCambiarDatos } from '@virikyna/shared/lib/cambiosDatos'
import { leerDePagina, recordarEnPagina } from '@virikyna/shared/lib/estadoPagina'
import { useBandeja } from '@virikyna/shared/src/components/documentos/DocumentosAbiertos'
import { supabase } from '../../lib/supabaseClient'
import { SearchInput } from '../../components/SearchInput'
import { abrirCargaFactura, abrirDetalleFactura } from './documentosFactura'
import type { FacturaCompraConProveedor } from './types'

// Facturas de compra vistas desde Virikyna Gestión — la carga usa el mismo RPC atómico
// `cargar_factura_compra` que Virikyna Local e Inventario (ver CargarFacturaCompraModal), así
// que un admin puede cargar una factura de mostrador sin ir a la caja. Lo exclusivo de esta app
// siguen siendo los dos botones del detalle: Editar (solo campos descriptivos) y Anular
// (docs/06_estructura_de_datos.md, RPCs 10 y 11) — ninguno de los dos existe en Virikyna Local.
export function FacturasCompraTab() {
  const [facturas, setFacturas] = useState<FacturaCompraConProveedor[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // Buscador por proveedor o número de comprobante. Recordado en la sesión (no en la URL: ?q= ya es
  // el de la pestaña Proveedores, en la misma página).
  const [busqueda, setBusquedaEstado] = useState(() => leerDePagina<string>('proveedores:facturas:q') ?? '')
  const setBusqueda = (v: string) => {
    setBusquedaEstado(v)
    recordarEnPagina('proveedores:facturas:q', v)
  }
  const visibles = useMemo(() => filtrarFacturasCompra(facturas, busqueda), [facturas, busqueda])
  // Detalle, carga nueva, copia (docs/33, también de anuladas) y borrador retomado se abren como
  // documentos de la bandeja (docs/73): se pueden minimizar e ir a otra pantalla.
  const bandeja = useBandeja()
  const verDetalle = (f: FacturaCompraConProveedor) => abrirDetalleFactura(bandeja, f, f.proveedor?.razon_social ?? '—')
  // Borradores de factura/NC (docs/54): arriba del listado; no cuentan en saldos.
  const borradores = useBorradores<PayloadBorradorFactura>(supabase, 'factura_compra', 'gestion')
  // Lo que se guarda o se cierra en un documento de la bandeja refresca el listado montado.
  useAlCambiarDatos('facturas_compra', () => void cargar())
  useAlCambiarDatos('borradores_factura', () => borradores.recargar())

  async function cargar() {
    setLoading(true)
    setError(null)

    const [facturasRes, proveedoresRes] = await Promise.all([
      supabase.from('facturas_compra_saldo').select('*').order('fecha_comprobante', { ascending: false }),
      supabase.from('proveedores').select('id, razon_social'),
    ])

    if (facturasRes.error) {
      setError(friendlyError(facturasRes.error))
      setLoading(false)
      return
    }

    const proveedoresPorId = new Map(
      ((proveedoresRes.data ?? []) as Pick<Proveedor, 'id' | 'razon_social'>[]).map((p) => [p.id, p.razon_social]),
    )
    const conProveedor = ((facturasRes.data ?? []) as FacturaCompraSaldo[]).map((f) => ({
      ...f,
      proveedor: { razon_social: proveedoresPorId.get(f.proveedor_id) ?? '—' },
    }))
    setFacturas(conProveedor)
    setLoading(false)
  }

  useEffect(() => {
    cargar()
  }, [])

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between gap-3">
        <p className="font-sans text-body-md text-ink-soft">
          Facturas, remitos y otros comprobantes de compra.
        </p>
        <div className="flex flex-shrink-0 items-center gap-3">
          <SearchInput value={busqueda} onChange={setBusqueda} placeholder="Buscar proveedor o N° de comprobante..." />
          <button
            type="button"
            onClick={() => abrirCargaFactura(bandeja)}
            className="rounded bg-accent px-4 py-3 font-sans text-label-bold text-white transition hover:bg-accent-dark"
          >
            + Nueva factura
          </button>
        </div>
      </div>

      {error && (
        <p className="mt-stack-md rounded bg-error/10 px-4 py-3 font-sans text-body-md text-error">{error}</p>
      )}

      {borradores.borradores.length > 0 && (
        <div className="mt-stack-md">
          <ListaBorradores
            supabase={supabase}
            sistema="gestion"
            lista={borradores}
            onRetomar={(b) => abrirCargaFactura(bandeja, { borrador: b })}
          />
        </div>
      )}

      <div className="mt-stack-md flex-1 overflow-auto rounded-xl shadow-sm">
        <table className="w-full text-left font-sans text-table-row">
          <thead>
            <tr className="bg-accent-light text-table-head uppercase text-accent-dark">
              <th className="min-w-[100px] whitespace-nowrap px-3 py-2.5">Fecha</th>
              <th className="min-w-[180px] whitespace-nowrap px-3 py-2.5">Proveedor</th>
              <th className="whitespace-nowrap px-3 py-2.5">Comprobante</th>
              <th className="whitespace-nowrap px-3 py-2.5 text-right">Total</th>
              <th className="whitespace-nowrap px-3 py-2.5 text-right">Saldo pendiente</th>
              <th className="whitespace-nowrap px-3 py-2.5"></th>
              <th className="w-[3rem] px-3 py-2.5">
                <span className="sr-only">Acciones</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr>
                <td className="px-4 py-4 text-ink-soft" colSpan={7}>
                  Cargando...
                </td>
              </tr>
            )}
            {!loading && facturas.length === 0 && (
              <tr>
                <td className="px-4 py-4 text-ink-soft" colSpan={7}>
                  No hay facturas de compra cargadas todavía.
                </td>
              </tr>
            )}
            {!loading && facturas.length > 0 && visibles.length === 0 && (
              <tr>
                <td className="px-4 py-4 text-ink-soft" colSpan={7}>
                  Ninguna factura coincide con "{busqueda.trim()}". Probá con otra parte del nombre del proveedor o del número.
                </td>
              </tr>
            )}
            {visibles.map((f) => (
              <tr
                key={f.id}
                onClick={() => verDetalle(f)}
                className={`cursor-pointer border-b border-table-divider last:border-0 even:bg-table-row-alt hover:bg-accent-light/40 ${
                  f.anulada ? 'text-ink-soft line-through' : ''
                }`}
              >
                <td className="whitespace-nowrap px-3 py-3 text-ink-soft">{formatFechaCorta(f.fecha_comprobante)}</td>
                <td className={`px-3 py-3 ${f.anulada ? '' : 'text-ink'}`}>{f.proveedor?.razon_social ?? '—'}</td>
                <td className="px-3 py-3 text-ink-soft">
                  {TIPO_LABEL[f.tipo_comprobante] ?? f.tipo_comprobante}
                  {f.letra ? ` ${f.letra}` : ''}
                  {f.numero_comprobante ? ` · ${f.numero_comprobante}` : ''}
                  <ChipTipoCompra tipo={f.tipo_compra} className="ml-2" />
                </td>
                <td className={`px-3 py-3 text-right ${f.anulada ? '' : 'text-ink'}`}>{formatCurrency(f.total)}</td>
                <td
                  className={`px-3 py-3 text-right font-semibold ${
                    f.anulada ? '' : f.saldo_pendiente > 0 ? 'text-error' : 'text-success'
                  }`}
                >
                  {formatCurrency(f.saldo_pendiente)}
                </td>
                <td className="px-3 py-3 text-right">
                  {f.anulada && (
                    <span className="no-underline">
                      <EstadoBadge variant="red">Anulada</EstadoBadge>
                    </span>
                  )}
                </td>
                <td className="px-3 py-3 text-right" onClick={(e) => e.stopPropagation()}>
                  <RowActionsMenu
                    ariaLabel={`Acciones para ${etiquetaComprobanteCompra(f)}`}
                    items={[
                      { label: 'Ver detalle', icon: Eye, onClick: () => verDetalle(f) },
                      { label: 'Copiar', icon: Copy, onClick: () => abrirCargaFactura(bandeja, { copiadaDeId: f.id }) },
                    ]}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
