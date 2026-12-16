import { useMemo, useState, type ReactNode } from 'react'
import {
  conteoPor,
  ConfirmDialog,
  ControlSegmentado,
  DIAS_REVISADO,
  descargarPdfTabla,
  descargarXlsx,
  diasDesde,
  EstadoBadge,
  FILTROS_ANALISIS_INICIALES,
  filtrarAnalisis,
  filtrarPorCriterio,
  fechaAR,
  formatCantidad,
  formatCurrency,
  formatFechaCorta,
  friendlyError,
  hoyAR,
  MostrarMas,
  OPCIONES_DIAS,
  ORDEN_POR_MODO,
  ordenarAnalisis,
  plataParada,
  ProveedorTexto,
  SelectBuscable,
  type CampoOrdenAnalisis,
  type FilaAnalisisPrecio,
  type FiltrosAnalisis,
  type ModoAnalisis,
  type OrdenAnalisis,
  type TipoPrecioFiltro,
} from '@virikyna/shared'
import { useAlCambiarDatos } from '@virikyna/shared/lib/cambiosDatos'
import { leerDePagina, recordarEnPagina } from '@virikyna/shared/lib/estadoPagina'
import { abrirProducto } from '@virikyna/shared/src/components/documentos/ProductoDocumento'
import { useDocumentosAbiertos } from '@virikyna/shared/src/components/documentos/DocumentosAbiertos'
import { supabase } from '../../../lib/supabaseClient'
import { ProductoFormModal } from '../../Inventario/ProductoFormModal'
import { ActualizarPreciosModal } from '../../Inventario/ActualizarPreciosModal'
import { describirFiltros, nombreExport, tablaExcel, tablaPdf, TITULO_MODO } from './exportar'
import { useAnalisisPrecios, useMarcarRevisado, useProductosYProveedores, useRecargarAnalisis } from './queries'

const PAGINA = 100
const CLAVE_FILTROS = 'dashboard:analisis:filtros'

const MODOS: { value: ModoAnalisis; label: string }[] = [
  { value: 'liquidar', label: 'Para liquidar (quietos)' },
  { value: 'subir', label: 'Para subir (se venden)' },
]

const TIPOS_PRECIO: { value: TipoPrecioFiltro; label: string }[] = [
  { value: 'todos', label: 'Todos los precios' },
  { value: 'manual', label: 'Solo precio manual' },
  { value: 'costo', label: 'Solo precio por costo' },
]

// Foco visible AA (accent-dark 5,2:1) — el borde accent solo da 2,4:1.
const FOCO = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-dark'
const CONTROL =
  'h-10 rounded border border-line bg-surface px-3 font-sans text-body-md text-ink outline-none focus:border-accent-dark focus:ring-1 focus:ring-accent-dark'
const BOTON =
  `h-10 whitespace-nowrap rounded border border-line bg-surface px-3 font-sans text-label-bold text-ink-soft transition hover:border-accent hover:text-accent-darker disabled:cursor-not-allowed disabled:opacity-50 ${FOCO}`
const BOTON_PRIMARIO = `h-10 whitespace-nowrap rounded bg-accent-dark px-4 font-sans text-label-bold text-white transition hover:bg-accent-darker disabled:cursor-not-allowed disabled:opacity-50 ${FOCO}`

function hace(dias: number): string {
  return dias === 0 ? 'hoy' : dias === 1 ? 'hace 1 día' : `hace ${dias} días`
}

// Dashboard › Análisis › Precios para revisar (docs/81). Dos listas: lo QUIETO para liquidar y lo que
// SE VENDE con un precio que quedó viejo, para subir. Tildar → "Actualizar precios" (el mismo modal de
// Inventario, acepta % negativo para bajar) o "Revisado, dejar el precio" (sale de la lista 60 días).
// Clic en la fila abre la ficha del artículo. Excel y PDF exportan lo tildado (si hay) o todo lo filtrado,
// en el orden de la tabla; sin filtros ni tildados sale la lista completa.
export function PreciosParaRevisar() {
  const hoy = hoyAR(0)
  const analisis = useAnalisisPrecios()
  const completos = useProductosYProveedores()
  const marcar = useMarcarRevisado()
  const recargar = useRecargarAnalisis()
  const bandeja = useDocumentosAbiertos()

  const [filtros, setFiltrosEstado] = useState<FiltrosAnalisis>(
    () => leerDePagina<FiltrosAnalisis>(CLAVE_FILTROS) ?? FILTROS_ANALISIS_INICIALES,
  )
  const [orden, setOrden] = useState<OrdenAnalisis | null>(null)
  const [seleccion, setSeleccion] = useState<Set<string>>(new Set())
  const [visibles, setVisibles] = useState(PAGINA)
  const [actualizando, setActualizando] = useState(false)
  const [confirmarRevisado, setConfirmarRevisado] = useState(false)
  const [mensaje, setMensaje] = useState<string | null>(null)
  const [errorAccion, setErrorAccion] = useState<string | null>(null)
  const [exportando, setExportando] = useState<'xlsx' | 'pdf' | null>(null)

  // Lo guardado en una ficha (precio, proveedor…) se ve al volver.
  useAlCambiarDatos('productos', () => void recargar())

  function setFiltros(cambio: Partial<FiltrosAnalisis>) {
    setFiltrosEstado((prev) => {
      const nuevo = { ...prev, ...cambio }
      recordarEnPagina(CLAVE_FILTROS, nuevo)
      return nuevo
    })
    setVisibles(PAGINA)
    setSeleccion(new Set())
    setMensaje(null)
  }

  const todas = analisis.data ?? []
  const delCriterio = useMemo(() => filtrarPorCriterio(todas, filtros, hoy), [todas, filtros, hoy])
  const ordenEfectivo = orden ?? ORDEN_POR_MODO[filtros.modo]
  const filtradas = useMemo(
    () => ordenarAnalisis(filtrarAnalisis(todas, filtros, hoy), ordenEfectivo),
    [todas, filtros, hoy, ordenEfectivo],
  )
  const opcionesMarca = useMemo(() => conteoPor(delCriterio, 'marca'), [delCriterio])
  const opcionesProveedor = useMemo(() => conteoPor(delCriterio, 'proveedor'), [delCriterio])
  // Cantidad de cada lista (para las pestañas), sin búsqueda ni filtros.
  const cantidadPorModo = useMemo(
    () => ({
      liquidar: filtrarPorCriterio(todas, { ...filtros, modo: 'liquidar' }, hoy).length,
      subir: filtrarPorCriterio(todas, { ...filtros, modo: 'subir' }, hoy).length,
    }),
    [todas, filtros, hoy],
  )

  const totalStock = filtradas.reduce((acc, f) => acc + f.stock, 0)
  const totalParado = filtradas.reduce((acc, f) => acc + plataParada(f), 0)
  const elegidas = filtradas.filter((f) => seleccion.has(f.productoId))
  const todasTildadas = filtradas.length > 0 && elegidas.length === filtradas.length
  // Lo que bajan Excel y PDF: los tildados que se ven con el filtro, o si no hay, todo lo filtrado.
  const aExportar = elegidas.length > 0 ? elegidas : filtradas

  const nombreMarca = filtros.marca || undefined
  const nombreProveedor = opcionesProveedor.find((o) => o.value === filtros.proveedor)?.label.replace(/ \(\d+\)$/, '')
  const productoPorId = useMemo(
    () => new Map((completos.data?.productos ?? []).map((p) => [p.id, p])),
    [completos.data],
  )

  function alternar(id: string) {
    setSeleccion((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function ordenarPor(campo: CampoOrdenAnalisis) {
    const texto = campo === 'producto' || campo === 'marca' || campo === 'proveedor'
    setOrden(
      ordenEfectivo.campo === campo
        ? { campo, dir: ordenEfectivo.dir === 'asc' ? 'desc' : 'asc' }
        : { campo, dir: texto ? 'asc' : 'desc' },
    )
  }

  function abrirFicha(f: FilaAnalisisPrecio) {
    const producto = productoPorId.get(f.productoId)
    if (!bandeja || !producto || !completos.data) return
    abrirProducto(bandeja, {
      supabase,
      producto,
      proveedores: completos.data.proveedores,
      renderFormulario: ({ producto: p, ...resto }) => (
        <ProductoFormModal key={p?.id ?? 'nuevo'} producto={p} {...resto} />
      ),
    })
  }

  async function exportar(formato: 'xlsx' | 'pdf') {
    setExportando(formato)
    setErrorAccion(null)
    try {
      const titulo = `Precios para revisar · ${TITULO_MODO[filtros.modo]}`
      const subtitulo = describirFiltros(filtros, {
        marca: nombreMarca,
        proveedor: nombreProveedor,
        cantidad: aExportar.length,
        hoy,
        soloTildados: elegidas.length > 0,
      })
      const nombre = nombreExport(filtros, hoy)
      if (formato === 'xlsx') descargarXlsx(tablaExcel(aExportar, titulo, subtitulo, hoy), nombre)
      else await descargarPdfTabla(tablaPdf(aExportar, titulo, subtitulo), nombre)
    } catch (e) {
      setErrorAccion(`No se pudo exportar: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setExportando(null)
    }
  }

  async function aplicarRevisado() {
    setErrorAccion(null)
    const ids = elegidas.map((f) => f.productoId)
    try {
      const n = await marcar.mutateAsync({ ids, dias: filtros.revisados ? null : DIAS_REVISADO })
      setMensaje(
        filtros.revisados
          ? `${n} producto${n === 1 ? '' : 's'} volvi${n === 1 ? 'ó' : 'eron'} a la lista.`
          : `${n} producto${n === 1 ? '' : 's'} marcado${n === 1 ? '' : 's'} como revisado${n === 1 ? '' : 's'}: no aparece${n === 1 ? '' : 'n'} hasta el ${formatFechaCorta(hoyAR(DIAS_REVISADO))}.`,
      )
      setSeleccion(new Set())
    } catch (e) {
      setErrorAccion(friendlyError(e as never))
    } finally {
      setConfirmarRevisado(false)
    }
  }

  function thOrden(campo: CampoOrdenAnalisis, children: ReactNode, derecha = false, titulo?: string) {
    const activo = ordenEfectivo.campo === campo
    return (
      <th
        scope="col"
        title={titulo}
        aria-sort={activo ? (ordenEfectivo.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
        className={`sticky top-0 z-10 bg-accent-light px-2 py-2.5 ${derecha ? 'text-right' : ''}`}
      >
        <button
          type="button"
          onClick={() => ordenarPor(campo)}
          className={`inline-flex items-center gap-1 uppercase hover:text-accent-darker ${FOCO} ${activo ? 'text-accent-darker' : ''}`}
        >
          {children}
          <span aria-hidden="true" className={activo ? '' : 'opacity-30'}>
            {activo && ordenEfectivo.dir === 'desc' ? '▼' : '▲'}
          </span>
        </button>
      </th>
    )
  }

  const error = analisis.error ? friendlyError(analisis.error as never) : null
  const explicacion =
    filtros.modo === 'liquidar'
      ? `Con stock, sin vender hace ${filtros.diasSinVenta} días o más (o nunca desde el 19/10) y con el precio sin cambiar hace ${filtros.diasPrecio} días o más. Primero lo que más plata tiene parada.`
      : `Se vendieron en los últimos ${filtros.diasSinVenta} días pero el precio no cambia hace ${filtros.diasPrecio} días o más: candidatos a subir. Primero lo que más se vende.`

  return (
    <div className="flex flex-col gap-stack-md">
      <div className="flex flex-col gap-3 rounded-lg bg-surface p-4 shadow-sm">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0">
            <h2 className="font-display text-headline-md text-accent-darker">Precios para revisar</h2>
            <p className="max-w-3xl font-sans text-body-md text-ink-soft">{explicacion}</p>
          </div>
          <ControlSegmentado
            legend="Lista"
            ocultarLegend
            opciones={MODOS.map((m) => ({
              value: m.value,
              label: analisis.data ? `${m.label} · ${cantidadPorModo[m.value]}` : m.label,
            }))}
            value={filtros.modo}
            onChange={(modo) => {
              setOrden(null)
              setFiltros({ modo })
            }}
          />
        </div>

        {/* Filtros */}
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex min-w-[14rem] flex-1 flex-col gap-1">
            <span className="font-sans text-label-md text-ink-soft">Buscar</span>
            <input
              type="search"
              value={filtros.q}
              onChange={(e) => setFiltros({ q: e.target.value })}
              placeholder="Nombre, marca, proveedor o código"
              className={CONTROL}
            />
          </label>
          <div className="flex flex-col gap-1">
            <span className="font-sans text-label-md text-ink-soft" aria-hidden="true">
              Marca
            </span>
            <SelectBuscable
              label="Marca"
              todasLabel="Todas las marcas"
              value={filtros.marca}
              opciones={opcionesMarca}
              onChange={(marca) => setFiltros({ marca })}
              className="w-52"
            />
          </div>
          <div className="flex flex-col gap-1">
            <span className="font-sans text-label-md text-ink-soft" aria-hidden="true">
              Proveedor
            </span>
            <SelectBuscable
              label="Proveedor"
              todasLabel="Todos los proveedores"
              value={filtros.proveedor}
              opciones={opcionesProveedor}
              onChange={(proveedor) => setFiltros({ proveedor })}
              className="w-60"
            />
          </div>
          <label className="flex flex-col gap-1">
            <span className="font-sans text-label-md text-ink-soft">
              {filtros.modo === 'liquidar' ? 'Sin vender hace' : 'Vendió en los últimos'}
            </span>
            <select
              value={filtros.diasSinVenta}
              onChange={(e) => setFiltros({ diasSinVenta: Number(e.target.value) })}
              className={CONTROL}
            >
              {OPCIONES_DIAS.map((d) => (
                <option key={d} value={d}>
                  {filtros.modo === 'liquidar' ? `${d} días o más` : `${d} días`}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="font-sans text-label-md text-ink-soft">Precio sin cambiar hace</span>
            <select
              value={filtros.diasPrecio}
              onChange={(e) => setFiltros({ diasPrecio: Number(e.target.value) })}
              className={CONTROL}
            >
              {OPCIONES_DIAS.map((d) => (
                <option key={d} value={d}>
                  {d} días o más
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="font-sans text-label-md text-ink-soft">Tipo de precio</span>
            <select
              value={filtros.tipoPrecio}
              onChange={(e) => setFiltros({ tipoPrecio: e.target.value as TipoPrecioFiltro })}
              className={CONTROL}
            >
              {TIPOS_PRECIO.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex h-10 items-center gap-2 font-sans text-body-md text-ink">
            <input
              type="checkbox"
              checked={filtros.revisados}
              onChange={(e) => setFiltros({ revisados: e.target.checked })}
              className="h-4 w-4 accent-accent-dark"
            />
            Ver los revisados
          </label>
          {(filtros.q || filtros.marca || filtros.proveedor || filtros.tipoPrecio !== 'todos') && (
            <button
              type="button"
              onClick={() => setFiltros({ q: '', marca: '', proveedor: '', tipoPrecio: 'todos' })}
              className={`h-10 rounded px-2 font-sans text-label-bold text-accent-dark hover:bg-accent-light ${FOCO}`}
            >
              Limpiar filtros
            </button>
          )}
        </div>

        {/* Resumen y acciones */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-table-divider pt-3">
          <p className="font-sans text-body-md text-ink" aria-live="polite">
            {analisis.isPending ? (
              'Cargando…'
            ) : (
              <>
                <strong className="font-semibold">{filtradas.length}</strong> producto{filtradas.length === 1 ? '' : 's'} ·{' '}
                {formatCantidad(totalStock)} unid. en stock ·{' '}
                <strong className="font-semibold text-accent-darker">{formatCurrency(totalParado)}</strong> a precio de venta
                {seleccion.size > 0 && <> · {elegidas.length} tildado{elegidas.length === 1 ? '' : 's'}</>}
              </>
            )}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setSeleccion(todasTildadas ? new Set() : new Set(filtradas.map((f) => f.productoId)))}
              disabled={filtradas.length === 0}
              className={BOTON}
            >
              {todasTildadas ? 'Destildar todos' : `Tildar los ${filtradas.length}`}
            </button>
            <button
              type="button"
              onClick={() => setConfirmarRevisado(true)}
              disabled={elegidas.length === 0 || marcar.isPending}
              className={BOTON}
              title={
                filtros.revisados
                  ? 'Vuelven a la lista'
                  : `No aparecen en esta lista por ${DIAS_REVISADO} días, sin cambiarles el precio`
              }
            >
              {filtros.revisados ? 'Volver a la lista' : 'Revisado, dejar precio'}
              {elegidas.length > 0 ? ` (${elegidas.length})` : ''}
            </button>
            <button
              type="button"
              onClick={() => setActualizando(true)}
              disabled={elegidas.length === 0 || !completos.data}
              className={BOTON_PRIMARIO}
              title={!completos.data ? 'Cargando productos…' : 'Subir o bajar un % a los tildados (negativo para bajar)'}
            >
              Actualizar precios{elegidas.length > 0 ? ` (${elegidas.length})` : ''}
            </button>
            <span className="mx-1 h-6 w-px bg-line" aria-hidden="true" />
            <button
              type="button"
              onClick={() => void exportar('xlsx')}
              disabled={aExportar.length === 0 || exportando !== null}
              className={BOTON}
              title={
                elegidas.length > 0
                  ? `Descarga solo los ${elegidas.length} tildados, en el orden de la tabla`
                  : 'Descarga la lista filtrada, en el orden de la tabla'
              }
            >
              {exportando === 'xlsx' ? 'Generando…' : `Excel${elegidas.length > 0 ? ` (${elegidas.length})` : ''}`}
            </button>
            <button
              type="button"
              onClick={() => void exportar('pdf')}
              disabled={aExportar.length === 0 || exportando !== null}
              className={BOTON}
              title={`PDF para imprimir ${elegidas.length > 0 ? `los ${elegidas.length} tildados` : 'la lista filtrada'}, con una columna para anotar el precio nuevo`}
            >
              {exportando === 'pdf' ? 'Generando…' : `PDF${elegidas.length > 0 ? ` (${elegidas.length})` : ''}`}
            </button>
          </div>
        </div>
      </div>

      {error && <p className="rounded bg-error/10 px-4 py-3 font-sans text-body-md text-error">{error}</p>}
      {errorAccion && <p className="rounded bg-error/10 px-4 py-3 font-sans text-body-md text-error">{errorAccion}</p>}
      {mensaje && (
        <p className="rounded bg-accent-light px-4 py-3 font-sans text-body-md text-accent-darker" role="status">
          {mensaje}
        </p>
      )}

      <div className="overflow-auto rounded-xl bg-surface shadow-sm" style={{ maxHeight: 'calc(100vh - 20rem)', minHeight: '18rem' }}>
        <table className="w-full table-fixed text-left font-sans text-table-row">
          <caption className="sr-only">
            {TITULO_MODO[filtros.modo]}: {filtradas.length} productos. Clic en un producto para abrir su ficha.
          </caption>
          <colgroup>
            <col className="w-10" />
            <col />
            <col className="w-[9%]" />
            <col className="w-[12%]" />
            <col className="w-[4.5rem]" />
            <col className="w-[7.5rem]" />
            <col className="w-[7rem]" />
            <col className="w-[7rem]" />
            <col className="w-[5.5rem]" />
            <col className="w-[8.5rem]" />
          </colgroup>
          <thead>
            <tr className="text-table-head uppercase text-accent-dark">
              <th scope="col" className="sticky top-0 z-10 bg-accent-light px-2 py-2.5">
                <input
                  type="checkbox"
                  checked={todasTildadas}
                  disabled={filtradas.length === 0}
                  onChange={() => setSeleccion(todasTildadas ? new Set() : new Set(filtradas.map((f) => f.productoId)))}
                  aria-label="Tildar todos los filtrados"
                  className="h-4 w-4 accent-accent-dark"
                />
              </th>
              {thOrden('producto', 'Producto')}
              {thOrden('marca', 'Marca')}
              {thOrden('proveedor', 'Proveedor')}
              {thOrden('stock', 'Stock', true)}
              {thOrden('precio', 'Precio', true)}
              {thOrden('cambio', 'Precio de', false, 'Último cambio de precio')}
              {thOrden('venta', 'Últ. venta', false, 'Última venta')}
              {thOrden('vendido', 'Vend. 30/90', true, 'Unidades vendidas en los últimos 30 y 90 días')}
              {thOrden('parado', '$ parado', true, 'Stock × precio de venta')}
            </tr>
          </thead>
          <tbody>
            {analisis.isPending && (
              <tr>
                <td colSpan={10} className="px-4 py-4 text-ink-soft">
                  Cargando…
                </td>
              </tr>
            )}
            {!analisis.isPending && filtradas.length === 0 && (
              <tr>
                <td colSpan={10} className="px-4 py-4 text-ink-soft">
                  {delCriterio.length === 0
                    ? filtros.revisados
                      ? 'No hay productos marcados como revisados en esta lista.'
                      : 'No hay productos en esta lista con estos días.'
                    : 'Ningún producto coincide con los filtros.'}
                </td>
              </tr>
            )}
            {filtradas.slice(0, visibles).map((f) => {
              const diasPrecio = diasDesde(f.ultimoCambioPrecio, hoy)
              const diasVenta = f.ultimaVenta ? diasDesde(f.ultimaVenta, hoy) : null
              const puedeAbrir = !!bandeja && productoPorId.has(f.productoId)
              return (
                <tr
                  key={f.productoId}
                  onClick={() => abrirFicha(f)}
                  className={`border-b border-table-divider last:border-0 even:bg-table-row-alt ${
                    puedeAbrir ? 'cursor-pointer hover:bg-accent-light/40' : ''
                  }`}
                >
                  <td className="px-2 py-2 align-top" onClick={(e) => e.stopPropagation()}>
                    <input
                      type="checkbox"
                      checked={seleccion.has(f.productoId)}
                      onChange={() => alternar(f.productoId)}
                      aria-label={`Tildar ${f.nombre}`}
                      className="h-4 w-4 accent-accent-dark"
                    />
                  </td>
                  <td className="px-2 py-2 align-top [overflow-wrap:anywhere]">
                    <button
                      type="button"
                      disabled={!puedeAbrir}
                      onClick={(e) => {
                        e.stopPropagation()
                        abrirFicha(f)
                      }}
                      className={`text-left font-semibold text-ink hover:text-accent-darker disabled:cursor-default disabled:hover:text-ink ${FOCO}`}
                    >
                      {f.nombre}
                    </button>
                    {(f.descripcion || f.codigo) && (
                      <span className="block font-sans text-label-md text-ink-soft">
                        {[f.codigo, f.descripcion].filter(Boolean).join(' · ')}
                      </span>
                    )}
                    {f.revisadoHasta && f.revisadoHasta >= hoy && (
                      <span className="mt-0.5 inline-block">
                        <EstadoBadge variant="neutral">Revisado hasta {formatFechaCorta(f.revisadoHasta)}</EstadoBadge>
                      </span>
                    )}
                  </td>
                  <td className="px-2 py-2 align-top text-ink-soft [overflow-wrap:anywhere]">{f.marca ?? ''}</td>
                  <td className="px-2 py-2 align-top [overflow-wrap:anywhere]">
                    <ProveedorTexto nombre={f.proveedor} />
                  </td>
                  <td className="px-2 py-2 text-right align-top tabular-nums text-ink">{formatCantidad(f.stock)}</td>
                  <td className="whitespace-nowrap px-2 py-2 text-right align-top tabular-nums">
                    <span className="font-semibold text-accent-darker">{formatCurrency(f.precioVenta)}</span>
                    <span className="block font-sans text-label-md text-ink-soft">{f.precioManual ? 'manual' : 'por costo'}</span>
                  </td>
                  <td className="px-2 py-2 align-top" title={`Último cambio de precio: ${formatFechaCorta(fechaAR(f.ultimoCambioPrecio))}`}>
                    <span className="block text-ink">{formatFechaCorta(fechaAR(f.ultimoCambioPrecio))}</span>
                    <span className="block font-sans text-label-md text-ink-soft">{hace(diasPrecio)}</span>
                  </td>
                  <td className="px-2 py-2 align-top">
                    {f.ultimaVenta && diasVenta !== null ? (
                      <>
                        <span className="block text-ink">{formatFechaCorta(fechaAR(f.ultimaVenta))}</span>
                        <span className="block font-sans text-label-md text-ink-soft">{hace(diasVenta)}</span>
                      </>
                    ) : (
                      <span className="font-semibold text-badge-amber-text">Nunca</span>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-2 py-2 text-right align-top tabular-nums text-ink">
                    {formatCantidad(f.unidades30)} <span className="text-ink-soft">/ {formatCantidad(f.unidades90)}</span>
                  </td>
                  <td className="whitespace-nowrap px-2 py-2 text-right align-top font-semibold tabular-nums text-ink">
                    {formatCurrency(plataParada(f))}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
        {filtradas.length > visibles && (
          <div className="p-3">
            <MostrarMas restantes={filtradas.length - visibles} onClick={() => setVisibles((v) => v + PAGINA)} />
          </div>
        )}
      </div>

      {actualizando && completos.data && (
        <ActualizarPreciosModal
          productos={completos.data.productos}
          proveedores={completos.data.proveedores}
          seleccionInicial={elegidas.map((f) => f.productoId)}
          onClose={() => setActualizando(false)}
          onSaved={(n) => {
            setActualizando(false)
            setSeleccion(new Set())
            setMensaje(
              `Precio actualizado en ${n} producto${n === 1 ? '' : 's'}. Salen de esta lista y quedan en "Cambios de precio" para reimprimir la etiqueta.`,
            )
            void recargar()
          }}
        />
      )}

      {confirmarRevisado && (
        <ConfirmDialog
          title={filtros.revisados ? 'Volver a la lista' : 'Revisado, dejar el precio'}
          mensaje={
            filtros.revisados
              ? `¿Volver a mostrar ${elegidas.length} producto${elegidas.length === 1 ? '' : 's'} en la lista?`
              : `¿Dejar el precio de ${elegidas.length} producto${elegidas.length === 1 ? '' : 's'} como está? No aparecen en "Precios para revisar" hasta el ${formatFechaCorta(hoyAR(DIAS_REVISADO))}. El precio no cambia.`
          }
          confirmLabel={filtros.revisados ? 'Volver a la lista' : 'Marcar revisados'}
          variant="primario"
          confirmando={marcar.isPending}
          onCancel={() => setConfirmarRevisado(false)}
          onConfirm={() => void aplicarRevisado()}
        />
      )}
    </div>
  )
}
