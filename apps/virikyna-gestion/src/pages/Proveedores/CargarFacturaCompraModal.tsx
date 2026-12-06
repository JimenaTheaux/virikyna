import { useState } from 'react'
import { CargarFacturaCompraModal as CargarFacturaCompraModalCompartido } from '@virikyna/shared'
import type { BorradorConNombres, PayloadBorradorFactura } from '@virikyna/shared'
import { supabase } from '../../lib/supabaseClient'
import { usePerfil } from '../../auth/AuthContext'
import { ProductoFormModal } from '../Inventario/ProductoFormModal'
import { FacturaCompraDetallePorId } from './FacturaCompraDetallePorId'

type Props = {
  onClose: () => void
  onSaved: () => void
  // Copiar una factura ya cargada (docs/33): el formulario la carga solo a partir del id.
  copiadaDeId?: string
  // Borrador a retomar desde la lista (docs/54).
  borrador?: BorradorConNombres<PayloadBorradorFactura>
  // Abierta como documento de la bandeja (docs/73).
  minimizable?: boolean
}

// La planilla vive en packages/shared (misma que Virikyna Local); acá solo se conecta el
// cliente de Supabase, el formulario de producto de esta app y el detalle que abre el link a la
// factura original de una copia. La carga usa el mismo RPC atómico `cargar_factura_compra`, así
// que un admin puede cargar una factura sin ir a la caja.
export function CargarFacturaCompraModal({ onClose, onSaved, copiadaDeId, borrador, minimizable }: Props) {
  const [originalId, setOriginalId] = useState<string | null>(null)
  const { perfil } = usePerfil()

  return (
    <>
      <CargarFacturaCompraModalCompartido
        supabase={supabase}
        onClose={onClose}
        onSaved={onSaved}
        copiadaDeId={copiadaDeId}
        sistema="gestion"
        borrador={borrador}
        minimizable={minimizable}
        onVerOriginal={setOriginalId}
        ofrecerAplicarACuenta
        // docs/57: contado = egreso general de Caja Gestión (sin caja abierta); el modal avisa al cerrar.
        pagoContado={{ origen: 'general', usuarioNombre: perfil?.nombre ?? '' }}
        crearProducto={({ proveedores, nombreInicial, codigoBarrasInicial, onClose: cerrar, onSaved: guardado, onUsarExistente, onEditarDuplicado }) => (
          <ProductoFormModal
            proveedores={proveedores}
            nombreInicial={nombreInicial}
            codigoBarrasInicial={codigoBarrasInicial}
            onClose={cerrar}
            onSaved={guardado}
            onEditarExistente={onUsarExistente}
            accionExistente="usar"
            onEditarDuplicado={onEditarDuplicado}
            onStockChanged={() => {}}
          />
        )}
        // "✎ Editar producto" de un ítem: el mismo formulario, en edición.
        editarProducto={({ producto, proveedores, nombreInicial, onClose: cerrar, onSaved: guardado }) => (
          <ProductoFormModal
            producto={producto}
            proveedores={proveedores}
            nombreInicial={nombreInicial}
            onClose={cerrar}
            onSaved={() => guardado()}
            onStockChanged={() => {}}
          />
        )}
      />
      {originalId && <FacturaCompraDetallePorId facturaId={originalId} onClose={() => setOriginalId(null)} />}
    </>
  )
}
