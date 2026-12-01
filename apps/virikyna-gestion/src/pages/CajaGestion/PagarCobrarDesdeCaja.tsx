import { useMemo } from 'react'
import {
  CobrarClienteModal,
  friendlyError,
  PagarProveedorModal,
  useCliente,
  useCobrosACuenta,
  useComprobantesCliente,
  useComprobantesProveedor,
  usePagosACuenta,
  useProveedor,
} from '@virikyna/shared'
import { datosSaldoInicial } from '@virikyna/shared/src/components/SaldoInicialCuenta'
import { supabase } from '../../lib/supabaseClient'
import { Modal } from '../../components/Modal'

// docs/76 (D6): pagar y cobrar desde Caja Gestión con el mismo formulario completo que las fichas
// (uno o varios comprobantes, varios medios, ajuste por redondeo y compensación si la cuenta está
// vinculada). Sin selección: se aplica a los comprobantes más viejos; el formulario lo avisa.

function Cargando({ titulo, error, onClose }: { titulo: string; error: unknown; onClose: () => void }) {
  return (
    <Modal title={titulo} onClose={onClose} dialogo={{ onEscape: onClose }} widthClassName="max-w-[480px]">
      <p className="font-sans text-body-md text-ink-soft">{error ? friendlyError(error as Error) : 'Cargando...'}</p>
    </Modal>
  )
}

export function PagarDesdeCaja({ proveedorId, onClose, onPagado }: { proveedorId: string; onClose: () => void; onPagado: () => void }) {
  const proveedorQ = useProveedor(supabase, proveedorId)
  const comprobantesQ = useComprobantesProveedor(supabase, proveedorId)
  const aCuentaQ = usePagosACuenta(supabase, proveedorId)
  const comprobantes = useMemo(() => comprobantesQ.data ?? [], [comprobantesQ.data])
  const proveedor = proveedorQ.data

  if (!proveedor || !comprobantesQ.data) {
    return <Cargando titulo="Registrar pago a proveedor" error={proveedorQ.error ?? comprobantesQ.error} onClose={onClose} />
  }
  const saldoInicial = datosSaldoInicial(proveedor)
  return (
    <PagarProveedorModal
      supabase={supabase}
      proveedorId={proveedorId}
      proveedorNombre={proveedor.razon_social}
      comprobantes={comprobantes}
      facturaIds={[]}
      notaCreditoIds={[]}
      origen="general"
      aCuenta={aCuentaQ.data?.total ?? 0}
      saldoInicialPendiente={saldoInicial ? Math.max(saldoInicial.pendiente, 0) : 0}
      onClose={onClose}
      onPagado={onPagado}
    />
  )
}

export function CobrarDesdeCaja({ clienteId, onClose, onCobrado }: { clienteId: string; onClose: () => void; onCobrado: () => void }) {
  const clienteQ = useCliente(supabase, clienteId)
  const comprobantesQ = useComprobantesCliente(supabase, clienteId)
  const aCuentaQ = useCobrosACuenta(supabase, clienteId)
  const cliente = clienteQ.data

  if (!cliente || !comprobantesQ.data) {
    return <Cargando titulo="Registrar cobro" error={clienteQ.error ?? comprobantesQ.error} onClose={onClose} />
  }
  return (
    <CobrarClienteModal
      supabase={supabase}
      cliente={cliente}
      comprobantes={comprobantesQ.data}
      ventaIds={[]}
      origen="general"
      aCuenta={aCuentaQ.data?.total ?? 0}
      onClose={onClose}
      onCobrado={onCobrado}
    />
  )
}
