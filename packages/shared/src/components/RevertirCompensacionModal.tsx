import { useState } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { useRevertirCompensacion } from '../../lib/compensacion'
import { formatCurrency } from '../../lib/format'
import { friendlyError } from '../../lib/supabaseErrors'
import { Modal } from './Modal'
import { Field, ErrorText, inputClass } from './FormField'

type Props = {
  supabase: SupabaseClient
  compensacionId: string
  monto: number
  proveedorId?: string | null
  clienteId?: string | null
  onClose: () => void
  onRevertida: () => void
}

// docs/76 — Revierte los dos lados juntos: la deuda del cliente y la del proveedor vuelven a como
// estaban, y las ventas internas que se habían finalizado por esta compensación vuelven a "a revisar".
export function RevertirCompensacionModal({ supabase, compensacionId, monto, proveedorId, clienteId, onClose, onRevertida }: Props) {
  const [motivo, setMotivo] = useState('')
  const [error, setError] = useState<string | null>(null)
  const mutation = useRevertirCompensacion(supabase)

  async function revertir() {
    setError(null)
    if (!motivo.trim()) {
      setError('Escribí el motivo.')
      return
    }
    try {
      await mutation.mutateAsync({ compensacionId, motivo, proveedorId, clienteId })
      onRevertida()
    } catch (err) {
      setError(friendlyError(err as Error))
    }
  }

  return (
    <Modal
      title="Revertir compensación"
      onClose={onClose}
      widthClassName="max-w-[520px]"
      footer={
        <div className="flex items-center justify-end gap-3">
          <button type="button" onClick={onClose} className="rounded px-4 py-3 font-sans text-label-bold text-ink-soft hover:bg-bg">
            Volver
          </button>
          <button
            type="button"
            onClick={() => void revertir()}
            disabled={mutation.isPending}
            className="rounded border border-error px-4 py-3 font-sans text-label-bold text-error transition hover:bg-error hover:text-white disabled:opacity-60"
          >
            {mutation.isPending ? 'Revirtiendo...' : 'Revertir'}
          </button>
        </div>
      }
    >
      <div className="flex flex-col gap-stack-md font-sans text-body-md">
        <p className="text-ink">
          Se deshace la compensación de <span className="font-semibold tabular-nums">{formatCurrency(monto)}</span> en las dos cuentas:
          el cliente vuelve a deber y al proveedor se le vuelve a deber lo mismo. No mueve plata.
        </p>
        <Field label="Motivo">
          <input data-autofocus value={motivo} onChange={(e) => setMotivo(e.target.value)} maxLength={200} className={inputClass} />
        </Field>
        {error && <ErrorText>{error}</ErrorText>}
      </div>
    </Modal>
  )
}
