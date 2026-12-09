import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Proveedor, UbicacionStock } from '../../types/database'
import type { ProductoConRelaciones } from '../../lib/inventario'
import { formatCurrency } from '../../lib/format'
import { MAYUSCULAS } from '../../lib/productoTexto'
import {
  aAlicuotaIvaCompra,
  totalItemFacturaCompra,
  type AlicuotaIvaCompra,
  type ItemFacturaCompraUI,
} from '../../lib/facturasCompra'
import type { CambioPrecioFactura } from '../../lib/precios'
import { selectClass } from './FormField'
import { MontoInput } from './MontoInput'
import { AvisoCambioPrecioFactura } from './AvisoCambioPrecioFactura'
import { AvisoProductoInactivoFactura } from './AvisosCopiaFactura'
import {
  AvisoCodigoFactura,
  AvisoItemLibreFactura,
  SugerenciasProductoFactura,
  useItemFacturaBusqueda,
} from './ItemFacturaBusqueda'

// Lo que necesita la planilla de un producto recién creado para dejar el ítem vinculado.
export type ProductoCreadoFactura = {
  id: string
  nombre: string
  costo: number | null
  marca: string | null
  codigo_barras: string | null
}

// Cada app aporta su propio formulario de producto (Local: ProductoFormSheet con rol; Gestión:
// ProductoFormModal) — la planilla solo lo monta cuando se elige "+ Crear producto nuevo".
export type CrearProductoRender = (args: {
  proveedores: Proveedor[]
  nombreInicial: string
  // Al crear desde la celda "Cód. barras" el código tipeado/escaneado va acá — nunca como nombre.
  codigoBarrasInicial?: string
  onClose: () => void
  onSaved: (creado?: ProductoCreadoFactura) => void
  // Aviso de código duplicado del alta → "Usar este producto existente": vincula el ítem a ese
  // producto en vez de crear otro (pasarlo al formulario con accionExistente="usar").
  onUsarExistente: (id: string) => void
  // Mismo aviso → "Editar ese producto": abre el existente en edición y, al guardar, deja el ítem
  // vinculado (para corregir el nombre de un producto recién creado desde la factura).
  onEditarDuplicado: (id: string) => void
}) => ReactNode

// Formulario de producto de cada app en modo edición, desde "✎ Editar producto" de la fila.
// `nombreInicial`: el nombre escrito en la fila, que reemplaza al guardado (la corrección).
export type EditarProductoRender = (args: {
  producto: ProductoConRelaciones
  proveedores: Proveedor[]
  nombreInicial?: string
  onClose: () => void
  onSaved: () => void
}) => ReactNode

type Props = {
  supabase: SupabaseClient
  item: ItemFacturaCompraUI
  index: number
  // Factura de servicios (docs/53): fila de descripción + importe, sin búsqueda de producto.
  servicios?: boolean
  puedeEliminar: boolean
  proveedores: Proveedor[]
  crearProducto: CrearProductoRender
  // Sin esto la fila no ofrece editar el producto vinculado (ej. Virikyna Inventario).
  editarProducto?: EditarProductoRender
  // Ítem marcado por la validación de "Guardar factura" (ej. sin producto seleccionado).
  conError?: boolean
  // Cómo queda el precio de venta del producto al guardar (cambiosPrecioFactura, lo calcula la planilla).
  cambioPrecio?: CambioPrecioFactura
  // Ver useItemFacturaBusqueda: foco en "Cód. barras" y avance con el lector.
  focoCodigo?: number
  onAvanzar?: () => void
  // docs/79: IVA del comprobante, para la fila que todavía no tiene el suyo.
  ivaComprobante: AlicuotaIvaCompra
  onChange: (cambios: Partial<ItemFacturaCompraUI>) => void
  onEliminar: () => void
}

const cellInputClass =
  'w-full rounded border border-transparent bg-transparent px-2 py-1.5 font-sans text-body-md text-ink outline-none focus:border-accent focus:bg-surface disabled:text-ink-soft'
const cellInputRightClass = `${cellInputClass} text-right`
// Tab (sin Shift) en "Depósito", la última celda: pasa a "Cód. barras" de la fila siguiente (o crea
// una), salteando ✕ Quitar y los botones de los avisos. Igual que el Enter en ese campo.
// Va en captura (onKeyDownCapture): el foco atrapado del Modal (useFocoAtrapado) escucha keydown en
// el contenedor y corta la propagación del Tab, así que un onKeyDown de React nunca lo recibiría.
function tabAFilaSiguiente(onAvanzar?: () => void) {
  return (e: KeyboardEvent<HTMLSelectElement>) => {
    if (e.key !== 'Tab' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || !onAvanzar) return
    e.preventDefault()
    e.stopPropagation()
    onAvanzar()
  }
}

const cellSelectClass = `${selectClass} !rounded !border-transparent !bg-transparent !px-2 !py-1.5 focus:!border-accent focus:!bg-surface`

// docs/79: IVA de la fila (21 % o exento). Una exenta se ve en ámbar para que no pase de largo.
function CeldaIva({
  item,
  index,
  ivaComprobante,
  onChange,
}: Pick<Props, 'item' | 'index' | 'ivaComprobante' | 'onChange'>) {
  const valor = item.ivaAlicuota ?? ivaComprobante
  return (
    <td className="px-2 py-1.5 align-top">
      <select
        value={String(valor)}
        onChange={(e) => onChange({ ivaAlicuota: aAlicuotaIvaCompra(e.target.value) })}
        aria-label={`IVA del ítem ${index + 1}`}
        title={valor === 0 ? 'Exento: este ítem no suma IVA' : 'IVA 21%'}
        className={`${cellSelectClass} ${valor === 0 ? '!text-badge-amber-text' : ''}`}
      >
        <option value="21">21%</option>
        <option value="0">Exento</option>
      </select>
    </td>
  )
}

// Fila de ítem de una factura de compra, en formato planilla (una <tr>, celdas editables inline)
// — la presentación de escritorio (Local y Gestión). Toda la lógica de búsqueda/escaneo/alta vive
// en useItemFacturaBusqueda, compartida con la tarjeta de celular de Virikyna Inventario; acá solo
// va el markup. El aviso de código no encontrado se muestra en una segunda fila debajo.
// En una factura de servicios (docs/53) va FilaServicio: otra fila, no un modo de esta, así la
// búsqueda de producto ni se monta.
export function ItemFacturaRow({ servicios = false, ...props }: Props) {
  return servicios ? <FilaServicio {...props} /> : <FilaArticulo {...props} />
}

function FilaArticulo({
  supabase,
  item,
  index,
  puedeEliminar,
  proveedores,
  crearProducto,
  editarProducto,
  conError = false,
  cambioPrecio,
  focoCodigo,
  onAvanzar,
  ivaComprobante,
  onChange,
  onEliminar,
}: Omit<Props, 'servicios'>) {
  const filaRef = useRef<HTMLTableRowElement>(null)
  const busqueda = useItemFacturaBusqueda({ supabase, item, onChange, onAvanzar, focoCodigo, contenedorRef: filaRef })
  const { codigoRef, productoRef } = busqueda
  const hayAvisoCodigo = busqueda.buscandoCodigo || busqueda.avisoCodigo !== null
  const inactivo = Boolean(item.productoId && item.productoInactivo)
  // Segunda fila debajo del ítem: producto inactivo (copia, docs/33), código no encontrado, ítem
  // sin producto (docs/50) y/o cambio de precio de venta.
  const hayAviso =
    inactivo || hayAvisoCodigo || busqueda.itemLibre || cambioPrecio !== undefined || busqueda.errorEdicion !== null
  const puedeEditar = Boolean(editarProducto && item.productoId)
  const fondoError = conError ? 'bg-error/10' : ''

  return (
    <>
      <tr
        ref={filaRef}
        data-item-key={item.key}
        className={`${hayAviso ? '' : 'border-b border-line last:border-b-0'} ${
          conError ? `${fondoError} outline outline-2 -outline-offset-2 outline-error` : 'hover:bg-bg/60'
        }`}
      >
        <td className="relative px-2 py-1.5 align-top">
          <input
            ref={codigoRef}
            value={item.codigoBarras}
            title={item.codigoBarras}
            onChange={(e) => busqueda.buscarPorCodigo(e.target.value)}
            onFocus={() => busqueda.setCampoActivo('codigo')}
            onBlur={() => busqueda.setCampoActivo(null)}
            onKeyDown={busqueda.onKeyDownCodigo}
            placeholder="Escaneá o tipeá"
            className={cellInputClass}
          />
          {busqueda.mostrarDropdownCodigo && (
            <SugerenciasProductoFactura busqueda={busqueda} campo="codigo" anchorRef={codigoRef} />
          )}
        </td>
        <td className="relative px-2 py-1.5 align-top">
          <input
            ref={productoRef}
            value={item.descripcion}
            title={item.descripcion}
            onChange={(e) => busqueda.buscarPorProducto(e.target.value)}
            onFocus={() => busqueda.setCampoActivo('producto')}
            onBlur={() => busqueda.setCampoActivo(null)}
            onKeyDown={busqueda.onKeyDownProducto}
            placeholder="Buscar por código, nombre o marca..."
            className={`${cellInputClass} ${MAYUSCULAS} ${puedeEditar ? 'pr-8' : ''}`}
          />
          {puedeEditar && (
            // Escribir en la celda busca OTRO producto; corregir este (nombre, marca, código) es acá.
            <button
              type="button"
              tabIndex={-1}
              onClick={busqueda.editarVinculado}
              title="Editar producto (nombre, marca, código…)"
              aria-label={`Editar el producto del ítem ${index + 1}`}
              className="absolute right-3 top-2.5 rounded px-1 font-sans text-body-md leading-none text-ink-soft hover:bg-accent-light hover:text-accent-dark"
            >
              ✎
            </button>
          )}
          {busqueda.mostrarDropdownProducto && (
            <SugerenciasProductoFactura busqueda={busqueda} campo="producto" anchorRef={productoRef} />
          )}
        </td>
        <td className="px-2 py-1.5 align-top">
          <input
            value={item.marca}
            title={item.marca}
            onChange={(e) => onChange({ marca: e.target.value })}
            placeholder="—"
            className={`${cellInputClass} ${MAYUSCULAS}`}
          />
        </td>
        <td className="px-2 py-1.5 align-top">
          <input
            type="number"
            inputMode="decimal"
            min="0"
            step="0.01"
            value={item.cantidad}
            onChange={(e) => onChange({ cantidad: e.target.value })}
            className={cellInputRightClass}
          />
        </td>
        <td className="px-2 py-1.5 align-top">
          <MontoInput
            value={item.precioUnitarioSinIva}
            onChange={(v) => onChange({ precioUnitarioSinIva: v })}
            aria-label={`Precio unitario sin IVA del ítem ${index + 1}`}
            className={cellInputRightClass}
          />
        </td>
        <td className="px-2 py-1.5 align-top">
          <input
            type="number"
            inputMode="decimal"
            min="0"
            max="100"
            step="0.01"
            value={item.descuentoPorcentaje}
            onChange={(e) => onChange({ descuentoPorcentaje: e.target.value })}
            className={cellInputRightClass}
          />
        </td>
        <CeldaIva item={item} index={index} ivaComprobante={ivaComprobante} onChange={onChange} />
        <td className="px-2 py-1.5 align-top">
          <select
            value={item.ubicacion}
            title={item.ubicacion === 'deposito' ? 'Depósito' : 'Local'}
            onChange={(e) => onChange({ ubicacion: e.target.value as UbicacionStock })}
            onKeyDownCapture={tabAFilaSiguiente(onAvanzar)}
            className={cellSelectClass}
          >
            <option value="local">Local</option>
            <option value="deposito">Depósito</option>
          </select>
        </td>
        <td className="px-2 py-1.5 text-right align-top">
          <span className="font-sans text-label-bold text-ink">{formatCurrency(totalItemFacturaCompra(item))}</span>
        </td>
        <td className="px-2 py-1.5 text-center align-top">
          {puedeEliminar && (
            <button
              type="button"
              onClick={onEliminar}
              aria-label={`Quitar ítem ${index + 1}`}
              className="rounded p-1 font-sans text-body-md text-ink-soft hover:bg-error/10 hover:text-error"
            >
              ✕
            </button>
          )}
        </td>

        {busqueda.creandoProducto &&
          crearProducto({
            proveedores,
            nombreInicial: busqueda.crearInicial.nombre,
            codigoBarrasInicial: busqueda.crearInicial.codigoBarras,
            onClose: busqueda.cerrarCrear,
            onSaved: busqueda.alCrear,
            onUsarExistente: busqueda.usarExistente,
            onEditarDuplicado: busqueda.editarDuplicado,
          })}
        {busqueda.editando &&
          editarProducto?.({
            producto: busqueda.editando.producto,
            proveedores,
            nombreInicial: busqueda.editando.nombreInicial,
            onClose: busqueda.cerrarEditar,
            onSaved: () => void busqueda.alEditar(),
          })}
      </tr>

      {hayAviso && (
        <tr className={`border-b border-line last:border-b-0 ${fondoError}`}>
          <td colSpan={10} className="px-2 pb-2">
            {inactivo && (
              <AvisoProductoInactivoFactura
                nombre={item.descripcion}
                onUsar={() => onChange({ productoInactivo: false })}
                onBuscarOtro={() => {
                  onChange({ productoId: null, productoPrecio: null, productoInactivo: false, descripcion: '', codigoBarras: '', marca: '' })
                  busqueda.buscarPorNombre()
                }}
              />
            )}
            {busqueda.errorEdicion && (
              <p role="alert" className="px-2 font-sans text-label-md text-error">
                {busqueda.errorEdicion}
              </p>
            )}
            {hayAvisoCodigo && <AvisoCodigoFactura busqueda={busqueda} />}
            <AvisoItemLibreFactura busqueda={busqueda} />
            <AvisoCambioPrecioFactura cambio={cambioPrecio} className="px-2" />
          </td>
        </tr>
      )}
    </>
  )
}

// Ítem de una factura de servicios (docs/53): descripción, importe sin IVA (precioUnitarioSinIva),
// descuento %, depósito (informativo: dónde se recibió o gestionó, no mueve stock) y subtotal.
// La cantidad no se muestra: queda en 1 y cargarFacturaCompra la manda así.
function FilaServicio({
  item,
  index,
  puedeEliminar,
  conError = false,
  focoCodigo,
  onAvanzar,
  ivaComprobante,
  onChange,
  onEliminar,
}: Omit<Props, 'servicios'>) {
  const descripcionRef = useRef<HTMLInputElement>(null)
  // Mismo pedido de foco que la fila de artículos (agregar ítem, cambiar de tipo), en la primera celda.
  useEffect(() => {
    if (focoCodigo) descripcionRef.current?.focus()
  }, [focoCodigo])

  return (
    <tr
      data-item-key={item.key}
      className={`border-b border-line last:border-b-0 ${
        conError ? 'bg-error/10 outline outline-2 -outline-offset-2 outline-error' : 'hover:bg-bg/60'
      }`}
    >
      <td className="px-2 py-1.5 align-top">
        <input
          ref={descripcionRef}
          value={item.descripcion}
          title={item.descripcion}
          onChange={(e) => onChange({ descripcion: e.target.value })}
          aria-label={`Descripción del ítem ${index + 1}`}
          placeholder="Ej.: flete, mantenimiento, honorarios"
          className={`${cellInputClass} ${MAYUSCULAS}`}
        />
      </td>
      <td className="px-2 py-1.5 align-top">
        <MontoInput
          value={item.precioUnitarioSinIva}
          onChange={(v) => onChange({ precioUnitarioSinIva: v })}
          aria-label={`Importe sin IVA del ítem ${index + 1}`}
          className={cellInputRightClass}
        />
      </td>
      <td className="px-2 py-1.5 align-top">
        <input
          type="number"
          inputMode="decimal"
          min="0"
          max="100"
          step="0.01"
          value={item.descuentoPorcentaje}
          onChange={(e) => onChange({ descuentoPorcentaje: e.target.value })}
          aria-label={`Descuento % del ítem ${index + 1}`}
          className={cellInputRightClass}
        />
      </td>
      <CeldaIva item={item} index={index} ivaComprobante={ivaComprobante} onChange={onChange} />
      <td className="px-2 py-1.5 align-top">
        <select
          value={item.ubicacion}
          title={item.ubicacion === 'deposito' ? 'Depósito' : 'Local'}
          onChange={(e) => onChange({ ubicacion: e.target.value as UbicacionStock })}
          onKeyDownCapture={tabAFilaSiguiente(onAvanzar)}
          aria-label={`Depósito del ítem ${index + 1}`}
          className={cellSelectClass}
        >
          <option value="local">Local</option>
          <option value="deposito">Depósito</option>
        </select>
      </td>
      <td className="px-2 py-1.5 text-right align-top">
        <span className="font-sans text-label-bold text-ink">{formatCurrency(totalItemFacturaCompra(item))}</span>
      </td>
      <td className="px-2 py-1.5 text-center align-top">
        {puedeEliminar && (
          <button
            type="button"
            onClick={onEliminar}
            aria-label={`Quitar ítem ${index + 1}`}
            className="rounded p-1 font-sans text-body-md text-ink-soft hover:bg-error/10 hover:text-error"
          >
            ✕
          </button>
        )}
      </td>
    </tr>
  )
}
