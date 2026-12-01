import { useId, useState } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { TipoCliente } from '../../types/database'
import { useProveedoresVinculables, useVincularProveedorCliente } from '../../lib/compensacion'
import { friendlyError } from '../../lib/supabaseErrors'
import { Modal } from './Modal'
import { Field, ErrorText, selectClass } from './FormField'

type Props = {
  supabase: SupabaseClient
  cliente: { id: string; nombre: string; cuit: string | null; tipo: TipoCliente }
  onClose: () => void
  onVinculado: (proveedorId: string) => void
}

// docs/76 — El vínculo cliente ↔ proveedor lo arma un administrador a mano: el sistema no lo
// adivina. Para una dueña o empleada, lo normal es crear el proveedor con sus datos (cuenta de
// sueldo). Para un tercero que es cliente y proveedor (ej. KOGAN), se elige el proveedor que ya
// existe; los que tienen el mismo CUIT aparecen primero.
export function VincularProveedorModal({ supabase, cliente, onClose, onVinculado }: Props) {
  const id = useId()
  const interno = cliente.tipo === 'interno'
  const [modo, setModo] = useState<'crear' | 'existente'>(interno ? 'crear' : 'existente')
  const [proveedorId, setProveedorId] = useState('')
  const [error, setError] = useState<string | null>(null)
  const vinculablesQ = useProveedoresVinculables(supabase, cliente.cuit, modo === 'existente')
  const vinculables = vinculablesQ.data ?? []
  const mutation = useVincularProveedorCliente(supabase)

  async function vincular() {
    setError(null)
    if (modo === 'existente' && !proveedorId) {
      setError('Elegí el proveedor.')
      return
    }
    try {
      const pid = await mutation.mutateAsync({ clienteId: cliente.id, proveedorId: modo === 'crear' ? null : proveedorId })
      onVinculado(pid)
    } catch (err) {
      setError(friendlyError(err as Error))
    }
  }

  const elegido = vinculables.find((p) => p.id === proveedorId)

  return (
    <Modal
      title="Vincular con un proveedor"
      onClose={onClose}
      widthClassName="max-w-[560px]"
      footer={
        <div className="flex items-center justify-end gap-3">
          <button type="button" onClick={onClose} className="rounded px-4 py-3 font-sans text-label-bold text-ink-soft hover:bg-bg">
            Cancelar
          </button>
          <button
            type="button"
            onClick={() => void vincular()}
            disabled={mutation.isPending}
            className="rounded bg-accent px-4 py-3 font-sans text-label-bold text-white transition hover:bg-accent-dark disabled:opacity-60"
          >
            {mutation.isPending ? 'Vinculando...' : modo === 'crear' ? 'Crear y vincular' : 'Vincular'}
          </button>
        </div>
      }
    >
      <div className="flex flex-col gap-stack-md font-sans text-body-md">
        <p className="text-ink-soft">
          Cliente: <span className="text-ink">{cliente.nombre}</span>
          {cliente.cuit && <span className="text-ink-soft"> · CUIT {cliente.cuit}</span>}
        </p>
        <p className="rounded bg-accent-light px-4 py-3 text-accent-darker">
          Vincular las dos cuentas permite <strong>compensar</strong>: descontar lo que debe como cliente de lo que se le debe como
          proveedor.
          {interno && ' Al ser una cuenta interna, lo que se le pague como proveedor se registra como Sueldo.'}
        </p>

        <fieldset className="flex flex-col gap-2">
          <legend className="sr-only">Cómo vincular</legend>
          <label className="flex items-start gap-2">
            <input type="radio" name={`${id}-modo`} checked={modo === 'crear'} onChange={() => setModo('crear')} className="mt-1 accent-accent" />
            <span>
              Crear un proveedor nuevo con los datos del cliente
              <span className="block text-label-md text-ink-soft">Lo habitual para dueñas y empleadas (cuenta de sueldo).</span>
            </span>
          </label>
          <label className="flex items-start gap-2">
            <input
              type="radio"
              name={`${id}-modo`}
              checked={modo === 'existente'}
              onChange={() => setModo('existente')}
              className="mt-1 accent-accent"
            />
            <span>
              Vincular con un proveedor que ya existe
              <span className="block text-label-md text-ink-soft">Cuando es la misma persona o empresa (ej. un proveedor que también compra).</span>
            </span>
          </label>
        </fieldset>

        {modo === 'existente' && (
          <Field label="Proveedor" hint={elegido?.coincideCuit ? 'Mismo CUIT que el cliente' : elegido ? 'Revisá que sea la misma persona o empresa' : undefined}>
            <select value={proveedorId} onChange={(e) => setProveedorId(e.target.value)} className={selectClass}>
              <option value="">{vinculablesQ.isPending ? 'Cargando...' : 'Elegí un proveedor'}</option>
              {vinculables.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.razon_social}
                  {p.cuit ? ` · ${p.cuit}` : ''}
                  {p.coincideCuit ? ' (mismo CUIT)' : ''}
                </option>
              ))}
            </select>
          </Field>
        )}

        {error && <ErrorText>{error}</ErrorText>}
      </div>
    </Modal>
  )
}
