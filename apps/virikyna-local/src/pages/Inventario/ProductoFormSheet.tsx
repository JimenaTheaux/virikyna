import { useEffect, useId, useState, type FormEvent } from 'react'
import type { PostgrestError } from '@supabase/supabase-js'
import type {
  EstadoProducto,
  Proveedor,
  RolUsuario,
  UbicacionStock,
} from '@virikyna/shared'
import { supabase } from '../../lib/supabaseClient'
import {
  calcularPrecio,
  useEliminarProducto,
  formulaPrecioVenta,
  InterruptorLlevaIva,
  formatCurrency,
  formatFechaHora,
  friendlyError,
  generarCodigoInterno,
  HistorialMovimientosTab,
  HistorialPrecioTab,
  PanelPestana,
  Pestanas,
  useHistorialMargen,
  IVA_PRODUCTO_DEFAULT,
  MAYUSCULAS,
  nombreConMarca,
  NotaRedondeoPrecio,
  avisoStockMinimo,
  STOCK_MINIMO_AYUDA,
  STOCK_MINIMO_LABEL,
  AvisoCambios,
} from '@virikyna/shared'
import type { DocumentoProducto, PestanaProducto } from '@virikyna/shared/src/components/inventario/ProductosTab'
import { AvisoSoloFactura } from '@virikyna/shared/src/components/inventario/AvisoSoloFactura'
import { CodigoBarrasBox } from '@virikyna/shared'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { Field, ErrorText, inputClass } from '../../components/FormField'
import { Modal } from '../../components/Modal'
import { ComprobanteModal } from '../../components/ComprobanteModal'
import { FacturaCompraDetallePorId } from '../Proveedores/FacturaCompraDetallePorId'
import { AjustarStockSheet } from './AjustarStockSheet'
import type { ProductoConRelaciones } from './types'
import { MontoInput } from '@virikyna/shared'

// Historial de precio sale de `auditoria` (solo admin). El de movimientos lo ve también el cajero
// (D2, docs/70): la base le devuelve movimientos y precios, sin cambios de datos.
const PESTANAS_ADMIN: { id: PestanaProducto; label: string }[] = [
  { id: 'datos', label: 'Datos' },
  { id: 'precio', label: 'Historial de precio' },
  { id: 'movimientos', label: 'Historial de movimientos' },
]
const PESTANAS_CAJERO = PESTANAS_ADMIN.filter((p) => p.id !== 'precio')

// Input compacto para que el formulario completo entre en una sola pantalla sin scroll interno.
const inputCompacto = inputClass.replace('px-4 py-2.5', 'px-3 py-1.5').replace('text-body-md', 'text-[15px]')

type ProductoCreado = { id: string; nombre: string; costo: number | null; marca: string | null; codigo_barras: string | null }

type Props = {
  producto?: ProductoConRelaciones
  proveedores: Proveedor[]
  rol: RolUsuario
  nombreInicial?: string
  // Código de barras con el que arranca un producto nuevo (ej. creado desde la celda de código de una factura).
  codigoBarrasInicial?: string
  onClose: () => void
  onSaved: (creado?: ProductoCreado) => void
  // Desde el aviso de código duplicado: ir directo a editar el producto que ya existe.
  onEditarExistente?: (id: string) => void
  // 'usar' desde la carga de factura: el aviso de duplicado ofrece usar el existente en el ítem.
  accionExistente?: 'editar' | 'usar'
  // Carga de factura: "Editar ese producto" del aviso de código duplicado.
  onEditarDuplicado?: (id: string) => void
  onStockChanged: () => void
  // Admin: tras eliminar el producto (docs/48) el listado cierra, recarga y avisa.
  onEliminado?: (nombre: string) => void
  // Abierta como documento de la bandeja (docs/73), desde Inventario.
  documento?: DocumentoProducto
}

export function ProductoFormSheet({
  producto,
  proveedores,
  rol,
  nombreInicial,
  codigoBarrasInicial,
  onClose,
  onSaved,
  onStockChanged,
  onEditarExistente,
  onEliminado,
  accionExistente,
  onEditarDuplicado,
  documento,
}: Props) {
  const esAdmin = rol === 'admin'

  // En edición, `nombreInicial` es la corrección escrita en la fila de una factura.
  const [nombre, setNombre] = useState(nombreInicial ?? producto?.nombre ?? '')
  const [descripcion, setDescripcion] = useState(producto?.descripcion ?? '')
  const [codigoBarras, setCodigoBarras] = useState(producto?.codigo_barras ?? codigoBarrasInicial ?? '')
  const [proveedorId, setProveedorId] = useState(producto?.proveedor_id ?? '')
  const [marca, setMarca] = useState(producto?.marca ?? '')
  // docs/34: producto con precio manual (carga inicial, sin costo). Un costo 0 junto a un precio
  // manual es el resto de un guardado viejo: se muestra vacío, igual que null.
  const manualOriginal = producto?.precio_manual ?? null
  const costoInicial =
    producto && manualOriginal !== null && Number(producto.costo ?? 0) === 0 ? '' : String(producto?.costo ?? '')
  const [costo, setCosto] = useState(costoInicial)
  const [precioManual, setPrecioManual] = useState(manualOriginal === null ? '' : String(manualOriginal))
  const [margen1, setMargen1] = useState(String(producto?.margen_1 ?? 0))
  const [margen2, setMargen2] = useState(String(producto?.margen_2 ?? 0))
  // Los márgenes siguen al proveedor (ver efecto de abajo) hasta que se editan a mano.
  const [margenesAuto, setMargenesAuto] = useState(true)
  const [stockMinimo, setStockMinimo] = useState(String(producto?.stock_minimo ?? 0))
  // docs/80: SERVICIO DE ENVIO — precio, proveedor, stock mínimo y stock quedan bloqueados.
  const soloFactura = !!producto?.no_inventariable
  const [estado, setEstado] = useState<EstadoProducto>(producto?.estado ?? 'activo')
  const [stock, setStock] = useState(producto?.stock_ubicaciones ?? [])
  const idAyudaMinimo = useId()
  const avisoMinimo = avisoStockMinimo({
    minimo: Number(stockMinimo) || 0,
    stockActual: stock.reduce((acc, s) => acc + Number(s.cantidad), 0),
    esAlta: !producto,
  })
  const [ajusteUbicacion, setAjusteUbicacion] = useState<UbicacionStock | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Eliminar (docs/48): solo admin y solo un producto ya guardado. Inactivar (si tiene historial)
  // cierra el formulario y recarga, igual que guardar.
  const eliminacion = useEliminarProducto({
    supabase,
    producto,
    onEliminado: (n) => onEliminado?.(n),
    onInactivado: () => onSaved(),
    onError: setError,
  })
  const puedeEliminar = Boolean(producto && esAdmin && onEliminado)
  const [saving, setSaving] = useState(false)
  const [dirty, setDirty] = useState(Boolean(producto && nombreInicial && nombreInicial !== producto.nombre))
  const [confirmCerrar, setConfirmCerrar] = useState(false)
  const [tab, setTabEstado] = useState<PestanaProducto>(documento?.tabInicial ?? 'datos')
  const setTab = (t: PestanaProducto) => {
    setTabEstado(t)
    documento?.onTabChange(t)
  }
  const idPestanas = useId()
  // Id propio del <form>: con dos fichas abiertas en la bandeja (docs/73), "Guardar" de una no
  // tiene que enviar el formulario de la otra.
  const idFormulario = useId()
  // Historial de precio (solo admin): también alimenta la línea "Última modificación de margen".
  const {
    cambios: cambiosMargen,
    usuarios: usuariosCambio,
    cargando: cargandoHistorial,
  } = useHistorialMargen(supabase, producto?.id, esAdmin)

  function pedirCierre() {
    if (dirty) {
      setConfirmCerrar(true)
    } else {
      onClose()
    }
  }

  // docs/78: los márgenes siguen al proveedor elegido hasta que un admin los edite a mano — en el
  // alta y también al editar: cambiar el proveedor de un producto existente trae los márgenes del
  // proveedor nuevo (la base hace lo mismo al guardar). Volver al proveedor original, o dejarlo sin
  // proveedor, deja los márgenes que el producto ya tenía.
  useEffect(() => {
    if (!margenesAuto) return
    if (producto && (!proveedorId || proveedorId === (producto.proveedor_id ?? ''))) {
      setMargen1(String(producto.margen_1 ?? 0))
      setMargen2(String(producto.margen_2 ?? 0))
      return
    }
    const proveedor = proveedores.find((p) => p.id === proveedorId)
    setMargen1(String(proveedor?.margen_1_default ?? 0))
    setMargen2(String(proveedor?.margen_2_default ?? 0))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proveedorId, margenesAuto, proveedores])

  const buscarProductoPorCodigo = async (codigo: string) => {
    const { data } = await supabase.from('productos').select('id, nombre').eq('codigo_barras', codigo).maybeSingle()
    return data ?? null
  }

  const costoNum = Number(costo) || 0
  const margen1Num = Number(margen1) || 0
  const margen2Num = Number(margen2) || 0
  // "Lleva IVA" (docs/47): 21 % o sin IVA. Un producto nuevo arranca con IVA.
  const ivaOriginal = Number(producto?.iva_porcentaje ?? IVA_PRODUCTO_DEFAULT)
  const [llevaIva, setLlevaIva] = useState(ivaOriginal > 0)
  const ivaPorcentaje = llevaIva ? IVA_PRODUCTO_DEFAULT : 0
  // Precio manual: sigue mientras no se cargue un costo. Cargar uno lo reemplaza por la fórmula.
  const conPrecioManual = manualOriginal !== null
  const costoTocado = costo.trim() !== costoInicial
  const reemplazaManual = conPrecioManual && costoTocado && costo.trim() !== ''
  const sigueManual = conPrecioManual && !reemplazaManual
  const precio = calcularPrecio({
    costo: sigueManual ? null : costo,
    margen1,
    margen2,
    iva: ivaPorcentaje,
    precioManual: sigueManual ? precioManual : null,
  })
  const precioVenta = precio.venta
  // Vista previa del switch: cómo queda el precio respecto del IVA guardado (con precio manual no cambia).
  const cambioPrecioIva =
    ivaPorcentaje !== ivaOriginal && !sigueManual
      ? { antes: calcularPrecio({ costo, margen1, margen2, iva: ivaOriginal }).venta, despues: precioVenta }
      : null

  async function recargarStock() {
    if (!producto) return
    const { data } = await supabase
      .from('stock_ubicaciones')
      .select('ubicacion, cantidad')
      .eq('producto_id', producto.id)
    setStock(data ?? [])
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError(null)

    const nombreLimpio = nombre.trim()
    if (!nombreLimpio) {
      setError('El nombre es obligatorio.')
      return
    }
    if (costoNum < 0) {
      setError('El costo no puede ser negativo.')
      return
    }
    if (sigueManual && !(Number(precioManual) > 0)) {
      setError('El precio de venta tiene que ser mayor a 0.')
      return
    }

    const codigoBarrasLimpio = codigoBarras.trim() || null

    const payload = {
      nombre: nombreLimpio,
      descripcion: descripcion.trim() || null,
      codigo_barras: codigoBarrasLimpio,
      proveedor_id: proveedorId || null,
      marca: marca.trim() || null,
      // Con precio manual no se guarda un costo 0 inventado: queda null (o el que ya tenía).
      costo: sigueManual ? (costoTocado || !producto?.costo ? null : producto.costo) : costoNum,
      margen_1: margen1Num,
      margen_2: margen2Num,
      iva_porcentaje: ivaPorcentaje,
      stock_minimo: Number(stockMinimo) || 0,
      estado,
      // Alta: la columna no se toca (sin cambios). Edición de un producto manual: el precio editado,
      // o null si se cargó un costo (el precio pasa a la fórmula, igual que con una factura).
      ...(conPrecioManual ? { precio_manual: sigueManual ? Number(precioManual) : null } : {}),
    }

    setSaving(true)
    let dbError: PostgrestError | null = null
    let creado: ProductoCreado | undefined

    if (producto) {
      const { error } = await supabase.from('productos').update(payload).eq('id', producto.id)
      dbError = error
    } else {
      // Alta sin código: el generador numérico de la base (20… + dígito EAN-13, docs/49), el mismo
      // de la carga inicial, guardado en codigo_barras (antes: INT-… alfanumérico en codigo_interno).
      const codigo = codigoBarrasLimpio ? { data: codigoBarrasLimpio, error: null } : await generarCodigoInterno(supabase)
      if (codigo.error) {
        dbError = codigo.error
      } else {
        const { data, error } = await supabase
          .from('productos')
          .insert({ ...payload, codigo_barras: codigo.data as string })
          .select('id, nombre, costo, marca, codigo_barras')
          .single()
        dbError = error
        creado = data ?? undefined
      }
    }
    setSaving(false)

    if (dbError) {
      setError(friendlyError(dbError))
      return
    }
    onSaved(creado)
  }

  const stockLocal = stock.find((s) => s.ubicacion === 'local')?.cantidad ?? 0
  const stockDeposito = stock.find((s) => s.ubicacion === 'deposito')?.cantidad ?? 0

  return (
    <Modal
      title={producto ? 'Editar producto' : 'Nuevo producto'}
      onClose={pedirCierre}
      cambiosSinGuardar={dirty}
      minimizable={documento?.minimizable}
      etiquetaBandeja={`Art. ${producto?.nombre ?? nombre}`}
      widthClassName="max-w-[960px]"
      footer={
        tab === 'datos' || !producto ? (
          <div className="flex flex-col gap-1.5">
            {error && <ErrorText>{error}</ErrorText>}
            <div className="flex items-center justify-end gap-2">
              {puedeEliminar && (
                <button
                  type="button"
                  onClick={eliminacion.pedir}
                  className="mr-auto rounded border border-error px-5 py-2.5 font-sans text-label-bold text-error transition hover:bg-error/10"
                >
                  Eliminar
                </button>
              )}
              <button
                type="button"
                onClick={pedirCierre}
                className="rounded border border-line px-5 py-2.5 font-sans text-label-bold text-ink-soft hover:bg-bg"
              >
                Cancelar
              </button>
              <button
                type="submit"
                form={idFormulario}
                disabled={saving}
                className="rounded bg-accent px-5 py-2.5 font-sans text-label-bold text-white transition hover:bg-accent-dark disabled:opacity-60"
              >
                {saving ? 'Guardando...' : 'Guardar producto'}
              </button>
            </div>
          </div>
        ) : undefined
      }
    >
      {documento && documento.avisoCambios.length > 0 && (
        <div className="mb-stack-md">
          <AvisoCambios titulo="Cambió algo mientras estaba minimizado:" avisos={documento.avisoCambios} />
        </div>
      )}
      {producto && (
        <Pestanas
          label="Secciones del producto"
          idBase={idPestanas}
          pestanas={esAdmin ? PESTANAS_ADMIN : PESTANAS_CAJERO}
          activa={tab}
          onChange={setTab}
        />
      )}

      {producto && esAdmin && tab === 'precio' ? (
        <PanelPestana idBase={idPestanas} id="precio">
          <HistorialPrecioTab cambios={cambiosMargen} usuarios={usuariosCambio} loading={cargandoHistorial} />
        </PanelPestana>
      ) : producto && tab === 'movimientos' ? (
        <PanelPestana idBase={idPestanas} id="movimientos">
          <HistorialMovimientosTab
            supabase={supabase}
            productoId={producto.id}
            ComprobanteModal={ComprobanteModal}
            FacturaCompraDetalle={FacturaCompraDetallePorId}
          />
        </PanelPestana>
      ) : (
      <PanelPestana idBase={producto ? idPestanas : null} id="datos">
      <form
        id={idFormulario}
        onSubmit={handleSubmit}
        onChangeCapture={() => setDirty(true)}
        className="grid grid-cols-[minmax(0,1fr)_240px] gap-stack-md"
      >
        <div className="flex flex-col gap-1.5">
          <CodigoBarrasBox
            value={codigoBarras}
            onChange={(v) => {
              setCodigoBarras(v)
              setDirty(true)
            }}
            buscarPorCodigo={buscarProductoPorCodigo}
            excluirId={producto?.id}
            onEditarExistente={onEditarExistente}
            accionExistente={accionExistente}
            onEditarDuplicado={onEditarDuplicado}
          />

          <div className="grid grid-cols-2 gap-2">
            <Field compact label="Nombre">
              <input
                value={nombre}
                onChange={(e) => setNombre(e.target.value)}
                placeholder="Ej: Agua mineral 500ml"
                className={`${inputCompacto} ${MAYUSCULAS}`}
              />
            </Field>
            <Field compact label="Marca">
              <input
                value={marca}
                onChange={(e) => setMarca(e.target.value)}
                placeholder="Ej: Coca Cola"
                className={`${inputCompacto} ${MAYUSCULAS}`}
              />
            </Field>
          </div>

          <Field compact label="Descripción (opcional)">
            <input value={descripcion} onChange={(e) => setDescripcion(e.target.value)} className={inputCompacto} />
          </Field>

          <div className={`grid gap-2 ${producto ? 'grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]' : 'grid-cols-[minmax(0,2fr)_minmax(0,1fr)]'}`}>
            <Field compact label="Proveedor">
              <select value={proveedorId} onChange={(e) => setProveedorId(e.target.value)} disabled={soloFactura} className={inputCompacto}>
                <option value="">Sin proveedor</option>
                {proveedores.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.razon_social}
                  </option>
                ))}
              </select>
            </Field>
            <Field compact label={STOCK_MINIMO_LABEL}>
              <input
                type="number"
                min="0"
                step="1"
                value={stockMinimo}
                onChange={(e) => setStockMinimo(e.target.value)}
                disabled={soloFactura}
                aria-describedby={idAyudaMinimo}
                className={inputCompacto}
              />
            </Field>
            {producto && (
              <Field compact label="Estado">
                <select
                  value={estado}
                  onChange={(e) => setEstado(e.target.value as EstadoProducto)}
                  className={inputCompacto}
                >
                  <option value="activo">Activo</option>
                  <option value="inactivo">Inactivo</option>
                </select>
              </Field>
            )}
          </div>
          {/* Ayuda del stock mínimo a todo el ancho (la columna del campo es angosta). */}
          <div id={idAyudaMinimo} className="-mt-1 flex flex-col gap-1">
            <p className="font-sans text-label-md text-ink-soft">{STOCK_MINIMO_AYUDA}</p>
            {avisoMinimo && (
              <p role="status" className="rounded bg-badge-amber-bg px-3 py-1.5 font-sans text-label-md text-badge-amber-text">
                {avisoMinimo}
              </p>
            )}
          </div>

          {soloFactura && <AvisoSoloFactura />}
          <fieldset disabled={soloFactura} className="m-0 min-w-0 rounded-lg border border-line px-3 py-2 disabled:opacity-60">
            <p className="mb-1 font-sans text-label-bold text-ink">Precio</p>
            <div className="grid grid-cols-3 gap-2">
              <Field compact label="Costo">
                <MontoInput
                  value={costo}
                  onChange={setCosto}
                  placeholder={conPrecioManual ? 'Sin costo' : '$ 0,00'}
                  className={inputCompacto}
                />
              </Field>
              <Field compact label="Margen 1 (%)">
                <input
                  type="number"
                  step="0.01"
                  value={margen1}
                  disabled={!esAdmin}
                  onChange={(e) => {
                    setMargenesAuto(false)
                    setMargen1(e.target.value)
                  }}
                  className={inputCompacto}
                />
              </Field>
              <Field compact label="Margen 2 (%)">
                <input
                  type="number"
                  step="0.01"
                  value={margen2}
                  disabled={!esAdmin}
                  onChange={(e) => {
                    setMargenesAuto(false)
                    setMargen2(e.target.value)
                  }}
                  className={inputCompacto}
                />
              </Field>
            </div>
            <div className="mt-2">
              <InterruptorLlevaIva
                checked={llevaIva}
                onChange={setLlevaIva}
                disabled={!esAdmin}
                conPrecioManual={sigueManual}
                cambioPrecio={cambioPrecioIva}
              />
            </div>
            {!esAdmin && (
              <p className="mt-2 font-sans text-label-md text-ink-soft">
                El margen y el IVA los define un administrador. Como cajero, solo cargás el costo.
              </p>
            )}
            {sigueManual && (
              <div className="mt-2 grid grid-cols-[1fr_2fr] items-end gap-2">
                <Field compact label="Precio de venta (manual)">
                  <MontoInput
                    value={precioManual}
                    onChange={setPrecioManual}
                    className={inputCompacto}
                  />
                </Field>
                <p className="pb-1.5 font-sans text-label-md text-ink-soft">
                  Se calcula automáticamente con la primera factura de compra.
                </p>
              </div>
            )}
            {reemplazaManual && manualOriginal !== null && (
              <p role="status" className="mt-2 rounded bg-badge-amber-bg px-3 py-1.5 font-sans text-label-md text-badge-amber-text">
                Al cargar un costo se reemplaza el precio manual ({formatCurrency(manualOriginal)}): el precio de venta
                pasa a calcularse con la fórmula.
              </p>
            )}
            <div className="mt-2 flex items-center justify-between rounded bg-accent-light/50 px-3 py-1">
              <p className="font-sans text-label-md text-ink-soft">
                {sigueManual ? (
                  'Precio de venta (manual)'
                ) : (
                  <>
                    Precio de venta{' '}
                    <span className="text-ink-soft/80">· {formulaPrecioVenta(ivaPorcentaje)}</span>
                  </>
                )}
              </p>
              <p className="font-display text-headline-md text-accent-darker">{formatCurrency(precioVenta)}</p>
            </div>
            <NotaRedondeoPrecio precio={precio} className="mt-1 text-right" />
            {producto && esAdmin && cambiosMargen.length > 0 && (
              <p className="mt-2 font-sans text-label-md text-ink-soft">
                Última modificación de margen: {formatFechaHora(cambiosMargen[0].createdAt)}
                {usuariosCambio.get(cambiosMargen[0].usuarioId)
                  ? ` — ${usuariosCambio.get(cambiosMargen[0].usuarioId)}`
                  : ''}
              </p>
            )}
          </fieldset>
        </div>

        <aside className="flex flex-col gap-2">
          <div>
            <p className="mb-1.5 font-sans text-label-md text-ink-soft">Vista previa</p>
            <div className="rounded-lg border border-line bg-surface p-3">
              <p className="font-sans text-label-md uppercase text-ink-soft">Código</p>
              <p className="truncate font-sans text-label-bold text-ink">{codigoBarras.trim() || '— sin escanear —'}</p>
              <p className="mt-2 font-sans text-label-md uppercase text-ink-soft">Nombre / marca</p>
              <p className="font-sans text-label-bold text-ink">
                {nombre.trim() || marca.trim() ? [nombre.trim(), marca.trim()].filter(Boolean).join(' · ') : '— vacío —'}
              </p>
              <p className="mt-2 font-sans text-label-md uppercase text-ink-soft">Precio de venta</p>
              <p className="font-display text-headline-md text-accent-darker">{formatCurrency(precioVenta)}</p>
            </div>
          </div>
          <p className="rounded-lg border border-line bg-surface p-3 font-sans text-label-md text-ink-soft">
            Se actualiza en vivo a medida que completás el formulario, para verificar antes de guardar.
          </p>

          {producto && (
            <div className="rounded-lg border border-line bg-surface p-3">
              <p className="font-sans text-label-bold text-ink">Stock por ubicación</p>
              <div className="mt-1.5 flex flex-col gap-1 font-sans text-body-md text-ink">
                <span className="flex items-center justify-between">
                  <span>
                    Local: <strong>{stockLocal}</strong>
                  </span>
                  {esAdmin && (
                    <button
                      type="button"
                      disabled={soloFactura}
                    onClick={() => setAjusteUbicacion('local')}
                      className="rounded px-2 py-0.5 font-sans text-label-md text-accent-dark hover:bg-accent-light disabled:cursor-not-allowed disabled:text-ink-soft disabled:hover:bg-transparent"
                    >
                      Ajustar
                    </button>
                  )}
                </span>
                <span className="flex items-center justify-between">
                  <span>
                    Depósito: <strong>{stockDeposito}</strong>
                  </span>
                  {esAdmin && (
                    <button
                      type="button"
                      disabled={soloFactura}
                    onClick={() => setAjusteUbicacion('deposito')}
                      className="rounded px-2 py-0.5 font-sans text-label-md text-accent-dark hover:bg-accent-light disabled:cursor-not-allowed disabled:text-ink-soft disabled:hover:bg-transparent"
                    >
                      Ajustar
                    </button>
                  )}
                </span>
              </div>
              {!esAdmin && (
                <p className="mt-2 font-sans text-label-md text-ink-soft">
                  El ajuste manual de stock lo hace solo un administrador.
                </p>
              )}
            </div>
          )}
        </aside>
      </form>
      </PanelPestana>
      )}

      {eliminacion.paso && (
        <ConfirmDialog
          title={eliminacion.textos[eliminacion.paso].title}
          mensaje={eliminacion.textos[eliminacion.paso].mensaje}
          confirmLabel={eliminacion.textos[eliminacion.paso].confirmLabel}
          confirmando={eliminacion.procesando}
          onCancel={eliminacion.cancelar}
          onConfirm={eliminacion.paso === 'confirmar' ? eliminacion.eliminar : eliminacion.inactivar}
        />
      )}

      {confirmCerrar && (
        <ConfirmDialog
          title="Cerrar sin guardar"
          mensaje="Hay cambios sin guardar en este formulario. ¿Querés cerrar de todos modos?"
          confirmLabel="Cerrar sin guardar"
          onCancel={() => setConfirmCerrar(false)}
          onConfirm={onClose}
        />
      )}

      {producto && ajusteUbicacion && (
        <AjustarStockSheet
          productoId={producto.id}
          productoNombre={nombreConMarca(producto)}
          ubicacion={ajusteUbicacion}
          onClose={() => setAjusteUbicacion(null)}
          onSaved={async () => {
            setAjusteUbicacion(null)
            await recargarStock()
            onStockChanged()
          }}
        />
      )}
    </Modal>
  )
}
