import { useState } from 'react'
import { CargarFacturaCompraModal as CargarFacturaCompraModalCompartido } from '@virikyna/shared'
import type { BorradorConNombres, PayloadBorradorFactura } from '@virikyna/shared'
import { supabase } from '../../lib/supabaseClient'
import { usePerfil } from '../../auth/AuthContext'
import { showToast } from '../../lib/toast'
import { ProductoFormSheet } from '../Inventario/ProductoFormSheet'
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

// La planilla vive en packages/shared (misma que Virikyna Gestión); acá solo se conecta el
// cliente de Supabase, el formulario de producto de esta app (que depende del rol del usuario) y
// el detalle que abre el link a la factura original de una copia. Si el proveedor tiene pagos a
// cuenta (docs/52), al guardar se ofrece aplicarlos a la factura nueva.
export function CargarFacturaCompraModal({ onClose, onSaved, copiadaDeId, borrador, minimizable }: Props) {
  const { rol, perfil } = usePerfil()
  const [originalId, setOriginalId] = useState<string | null>(null)

  return (
    <>
      <CargarFacturaCompraModalCompartido
        supabase={supabase}
        onClose={onClose}
        onSaved={onSaved}
        copiadaDeId={copiadaDeId}
        sistema="local"
        borrador={borrador}
        minimizable={minimizable}
        onVerOriginal={setOriginalId}
        ofrecerAplicarACuenta
        // docs/57: contado sale del cajón (entra en el cierre del día) y exige caja abierta.
        pagoContado={{ origen: 'turno', usuarioNombre: perfil?.nombre ?? '', onRegistrado: showToast }}
        crearProducto={({ proveedores, nombreInicial, codigoBarrasInicial, onClose: cerrar, onSaved: guardado, onUsarExistente, onEditarDuplicado }) =>
          rol ? (
            <ProductoFormSheet
              proveedores={proveedores}
              rol={rol}
              nombreInicial={nombreInicial}
              codigoBarrasInicial={codigoBarrasInicial}
              onClose={cerrar}
              onSaved={guardado}
              onEditarExistente={onUsarExistente}
              accionExistente="usar"
              onEditarDuplicado={onEditarDuplicado}
              onStockChanged={() => {}}
            />
          ) : null
        }
        // "✎ Editar producto" de un ítem: el mismo formulario, en edición (con los permisos del rol).
        editarProducto={({ producto, proveedores, nombreInicial, onClose: cerrar, onSaved: guardado }) =>
          rol ? (
            <ProductoFormSheet
              producto={producto}
              proveedores={proveedores}
              rol={rol}
              nombreInicial={nombreInicial}
              onClose={cerrar}
              onSaved={() => guardado()}
              onStockChanged={() => {}}
            />
          ) : null
        }
      />
      {originalId && <FacturaCompraDetallePorId facturaId={originalId} onClose={() => setOriginalId(null)} />}
    </>
  )
}
