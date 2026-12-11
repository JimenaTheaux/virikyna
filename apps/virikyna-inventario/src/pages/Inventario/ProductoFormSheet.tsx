import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { PostgrestError } from '@supabase/supabase-js'
import type { EstadoProducto, Proveedor, RolUsuario, UbicacionStock } from '@virikyna/shared'
import {
  BottomSheet,
  calcularPrecio,
  useEliminarProducto,
  formulaPrecioVenta,
  InterruptorLlevaIva,
  formatCurrency,
  friendlyError,
  generarCodigoInterno,
  IVA_PRODUCTO_DEFAULT,
  MAYUSCULAS,
  nombreConMarca,
  NotaRedondeoPrecio,
  avisoStockMinimo,
  STOCK_MINIMO_AYUDA,
  STOCK_MINIMO_LABEL,
} from '@virikyna/shared'
import { CodigoBarrasBox } from '@virikyna/shared'
import { buscarProductoPorCodigoBarras } from '../../lib/productos'
import { supabase } from '../../lib/supabaseClient'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { Field, ErrorText, inputClass, selectClass } from '../../components/FormField'
import { AjustarStockSheet } from './AjustarStockSheet'
import { AvisoSoloFactura } from '@virikyna/shared/src/components/inventario/AvisoSoloFactura'
import type { ProductoConRelaciones } from './types'

type ProductoCreado = { id: string; nombre: string; costo: number | null; marca: string | null; codigo_barras: string | null }

type Props = {
  producto?: ProductoConRelaciones
  proveedores: Proveedor[]
  rol: RolUsuario
  codigoBarrasInicial?: string
  nombreInicial?: string
  onClose: () => void
  onSaved: (creado?: ProductoCreado) => void
  // Desde el aviso de código duplicado: ir directo a editar el producto que ya existe (catálogo) o
  // usarlo en el ítem (carga de factura, con accionExistente="usar").
  onEditarExistente?: (id: string) => void
  accionExistente?: 'editar' | 'usar'
  onStockChanged: () => void
  // Admin: tras eliminar el producto (docs/48) el listado cierra, recarga y avisa.
  onEliminado?: (nombre: string) => void
}

// Mismas reglas que apps/virikyna-local/src/pages/Inventario/ProductoFormModal.tsx (alta, edición,
// márgenes exclusivos admin, ajuste de stock exclusivo admin) — solo cambia la presentación
// (bottom sheet en vez de modal centrado) y que el código de barras se puede completar
// escaneando con la cámara, no solo tipeando.
export function ProductoFormSheet({
  producto,
  proveedores,
  rol,
  codigoBarrasInicial,
  nombreInicial,
  onClose,
  onSaved,
  onStockChanged,
  onEditarExistente,
  onEliminado,
  accionExistente = 'editar',
}: Props) {
  const esAdmin = rol === 'admin'

  const [nombre, setNombre] = useState(producto?.nombre ?? nombreInicial ?? '')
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
  // Errores de un campo puntual: se muestran debajo de ese campo y se lleva la vista hasta él
  // (antes el mensaje aparecía solo abajo, junto a los botones, lejos del campo que falló).
  const [errorNombre, setErrorNombre] = useState<string | null>(null)
  const [errorCodigo, setErrorCodigo] = useState<string | null>(null)
  const nombreRef = useRef<HTMLInputElement>(null)
  const codigoBoxRef = useRef<HTMLDivElement>(null)
  const [saving, setSaving] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [confirmCerrar, setConfirmCerrar] = useState(false)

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
    setErrorNombre(null)
    setErrorCodigo(null)

    const nombreLimpio = nombre.trim()
    if (!nombreLimpio) {
      setErrorNombre('El nombre es obligatorio.')
      nombreRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      nombreRef.current?.focus({ preventScroll: true })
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
      // codigo_barras es UNIQUE en la base: en vez del mensaje genérico, decir qué campo choca.
      if (dbError.code === '23505' && codigoBarrasLimpio) {
        setErrorCodigo('Ya existe otro producto con este código de barras.')
        codigoBoxRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
        return
      }
      setError(friendlyError(dbError))
      return
    }
    onSaved(creado)
  }

  const buscarProductoPorCodigo = async (codigo: string) => {
    const p = await buscarProductoPorCodigoBarras(codigo)
    return p ? { id: p.id, nombre: p.nombre } : null
  }

  const stockLocal = stock.find((s) => s.ubicacion === 'local')?.cantidad ?? 0
  const stockDeposito = stock.find((s) => s.ubicacion === 'deposito')?.cantidad ?? 0

  return (
    <BottomSheet
      title={producto ? 'Editar producto' : 'Nuevo producto'}
      onClose={pedirCierre}
      cambiosSinGuardar={dirty}
      footer={
        <div className="flex flex-col gap-2">
          {error && <ErrorText>{error}</ErrorText>}
          <div className="grid grid-cols-2 gap-3">
            <button
              type="button"
              onClick={pedirCierre}
              className="min-h-12 rounded border border-line px-4 font-sans text-label-bold text-ink-soft active:bg-bg"
            >
              Cancelar
            </button>
            <button
              type="submit"
              form="form-producto"
              disabled={saving}
              className="min-h-12 rounded bg-accent px-4 font-sans text-label-bold text-white transition hover:bg-accent-dark disabled:opacity-60"
            >
              {saving ? 'Guardando...' : 'Guardar'}
            </button>
          </div>
        </div>
      }
    >
      <form
        id="form-producto"
        onSubmit={handleSubmit}
        onChangeCapture={() => setDirty(true)}
        className="flex flex-col gap-stack-md"
      >
        <div ref={codigoBoxRef} className="scroll-mt-4">
          <CodigoBarrasBox
            value={codigoBarras}
            onChange={(v) => {
              setCodigoBarras(v)
              setErrorCodigo(null)
              setDirty(true)
            }}
            buscarPorCodigo={buscarProductoPorCodigo}
            excluirId={producto?.id}
            onEditarExistente={onEditarExistente}
            accionExistente={accionExistente}
            size="touch"
          />
          {errorCodigo && <p className="mt-1 font-sans text-label-md text-error">{errorCodigo}</p>}
        </div>

        <Field label="Nombre">
          <input
            ref={nombreRef}
            value={nombre}
            onChange={(e) => {
              setNombre(e.target.value)
              setErrorNombre(null)
            }}
            aria-invalid={errorNombre ? true : undefined}
            className={`${inputClass} ${MAYUSCULAS} ${errorNombre ? '!border-error' : ''}`}
          />
          {errorNombre && <span className="font-sans text-label-md text-error">{errorNombre}</span>}
        </Field>

        <Field label="Marca">
          <input value={marca} onChange={(e) => setMarca(e.target.value)} className={`${inputClass} ${MAYUSCULAS}`} />
        </Field>

        <Field label="Descripción">
          <input value={descripcion} onChange={(e) => setDescripcion(e.target.value)} className={inputClass} />
        </Field>

        <Field label="Proveedor">
          <select value={proveedorId} onChange={(e) => setProveedorId(e.target.value)} disabled={soloFactura} className={selectClass}>
            <option value="">Sin proveedor</option>
            {proveedores.map((p) => (
              <option key={p.id} value={p.id}>
                {p.razon_social}
              </option>
            ))}
          </select>
        </Field>
        {soloFactura && <AvisoSoloFactura />}
        <fieldset disabled={soloFactura} className="m-0 min-w-0 rounded border border-line p-4 disabled:opacity-60">
          {/* Costo solo y los dos márgenes en 2 columnas: 3 columnas a 360px dejan ~58px útiles por
              campo y cortan valores de más de 6 caracteres. */}
          <div className="flex flex-col gap-stack-sm">
            <Field label="Costo">
              <input
                type="number"
                inputMode="decimal"
                min="0"
                step="0.01"
                value={costo}
                onChange={(e) => setCosto(e.target.value)}
                placeholder={conPrecioManual ? 'Sin costo' : undefined}
                className={inputClass}
              />
            </Field>
            <div className="grid grid-cols-2 gap-stack-sm">
              <Field label="Margen 1 (%)">
                <input
                  type="number"
                  inputMode="decimal"
                  step="0.01"
                  value={margen1}
                  disabled={!esAdmin}
                  onChange={(e) => {
                    setMargenesAuto(false)
                    setMargen1(e.target.value)
                  }}
                  className={inputClass}
                />
              </Field>
              <Field label="Margen 2 (%)">
                <input
                  type="number"
                  inputMode="decimal"
                  step="0.01"
                  value={margen2}
                  disabled={!esAdmin}
                  onChange={(e) => {
                    setMargenesAuto(false)
                    setMargen2(e.target.value)
                  }}
                  className={inputClass}
                />
              </Field>
            </div>
          </div>
          <div className="mt-3">
            <InterruptorLlevaIva
              checked={llevaIva}
              onChange={setLlevaIva}
              disabled={!esAdmin}
              conPrecioManual={sigueManual}
              cambioPrecio={cambioPrecioIva}
              size="touch"
            />
          </div>
          {!esAdmin && (
            <p className="mt-2 font-sans text-label-md text-ink-soft">
              El margen y el IVA los define un administrador. Como cajero, solo cargás el costo.
            </p>
          )}
          {sigueManual && (
            <div className="mt-3">
              <Field label="Precio de venta (manual)" hint="Se calcula automáticamente con la primera factura de compra.">
                <input
                  type="number"
                  inputMode="decimal"
                  min="0"
                  step="0.01"
                  value={precioManual}
                  onChange={(e) => setPrecioManual(e.target.value)}
                  className={inputClass}
                />
              </Field>
            </div>
          )}
          {reemplazaManual && manualOriginal !== null && (
            <p role="status" className="mt-3 rounded bg-badge-amber-bg px-3 py-2 font-sans text-label-md text-badge-amber-text">
              Al cargar un costo se reemplaza el precio manual ({formatCurrency(manualOriginal)}): el precio de venta pasa
              a calcularse con la fórmula.
            </p>
          )}
          <p className="mt-3 font-display text-headline-md text-accent-darker">
            Precio de venta{sigueManual ? ' (manual)' : ''}: {formatCurrency(precioVenta)}
          </p>
          <NotaRedondeoPrecio precio={precio} />
          {!sigueManual && (
            <p className="font-sans text-label-md text-ink-soft">{formulaPrecioVenta(ivaPorcentaje)}</p>
          )}
        </fieldset>

        <Field label={STOCK_MINIMO_LABEL} hint={STOCK_MINIMO_AYUDA}>
          <input
            type="number"
            inputMode="numeric"
            min="0"
            step="1"
            value={stockMinimo}
            onChange={(e) => setStockMinimo(e.target.value)}
            disabled={soloFactura}
            className={inputClass}
          />
        </Field>
        {avisoMinimo && (
          <p role="status" className="-mt-2 rounded bg-badge-amber-bg px-3 py-2 font-sans text-label-md text-badge-amber-text">
            {avisoMinimo}
          </p>
        )}

        {producto && (
          <Field label="Estado">
            <select value={estado} onChange={(e) => setEstado(e.target.value as EstadoProducto)} className={selectClass}>
              <option value="activo">Activo</option>
              <option value="inactivo">Inactivo</option>
            </select>
          </Field>
        )}

        {producto && (
          <div className="rounded border border-line p-4">
            <p className="font-sans text-label-bold text-ink">Stock por ubicación</p>
            <div className="mt-2 flex flex-col gap-2 font-sans text-body-md text-ink">
              <span className="flex items-center justify-between">
                Local: <strong>{stockLocal}</strong>
                {esAdmin && (
                  <button
                    type="button"
                    disabled={soloFactura}
                    onClick={() => setAjusteUbicacion('local')}
                    className="min-h-11 rounded px-4 font-sans text-label-bold text-accent-dark active:bg-accent-light disabled:text-ink-soft disabled:active:bg-transparent"
                  >
                    Ajustar
                  </button>
                )}
              </span>
              <span className="flex items-center justify-between">
                Depósito: <strong>{stockDeposito}</strong>
                {esAdmin && (
                  <button
                    type="button"
                    disabled={soloFactura}
                    onClick={() => setAjusteUbicacion('deposito')}
                    className="min-h-11 rounded px-4 font-sans text-label-bold text-accent-dark active:bg-accent-light disabled:text-ink-soft disabled:active:bg-transparent"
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

        {puedeEliminar && (
          <button
            type="button"
            onClick={eliminacion.pedir}
            className="min-h-12 rounded border border-error px-4 font-sans text-label-bold text-error active:bg-error/10"
          >
            Eliminar producto
          </button>
        )}
      </form>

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

      {eliminacion.paso && (
        <ConfirmDialog
          title={eliminacion.textos[eliminacion.paso].title}
          mensaje={eliminacion.textos[eliminacion.paso].mensaje}
          confirmLabel={eliminacion.textos[eliminacion.paso].confirmLabel}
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
    </BottomSheet>
  )
}
