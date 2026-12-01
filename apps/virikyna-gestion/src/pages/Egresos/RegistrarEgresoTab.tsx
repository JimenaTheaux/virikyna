import { useState, type FormEvent } from 'react'
import type { CategoriaEgreso, FormaPagoEgreso } from '@virikyna/shared'
import { fechaHoyISO, friendlyError, registrarEgresoGeneral } from '@virikyna/shared'
import { supabase } from '../../lib/supabaseClient'
import { CATEGORIA_EGRESO_LABEL, CATEGORIAS_EGRESO_GENERAL, FORMA_PAGO_EGRESO_LABEL } from '../../lib/caja'
import { Field, ErrorText, inputClass, selectClass } from '../../components/FormField'
import { useEnterComoTab } from '@virikyna/shared'
import { MontoInput } from '@virikyna/shared'
import { useAvisoSalidaSinGuardar } from '@virikyna/shared/src/components/AvisoSalidaSinGuardar'
import { useCuentasTransferencia } from '@virikyna/shared/lib/cuentasTransferencia'
import { SelectorCuentaTransferencia } from '@virikyna/shared/src/components/MediosPagoEditor'

const FORMAS_PAGO_EGRESO = Object.keys(FORMA_PAGO_EGRESO_LABEL) as FormaPagoEgreso[]

// Exclusivo Gestión — siempre origen='general'. Nunca se mezcla con el egreso de turno que
// carga un cajero desde el Cierre de Caja de Virikyna Local (origen='turno').
export function RegistrarEgresoTab() {
  const enterComoTab = useEnterComoTab()
  const [categoria, setCategoria] = useState<CategoriaEgreso>('sueldo')
  const [monto, setMonto] = useState('')
  const [descripcion, setDescripcion] = useState('')
  const [formaPago, setFormaPago] = useState<FormaPagoEgreso>('efectivo')
  // docs/77: la transferencia sale de Mercado Pago o de Galicia (Alicia elige).
  const [cuentaId, setCuentaId] = useState('')
  const cuentasQ = useCuentasTransferencia(supabase)
  // Arranca en hoy pero es editable — para cargar un gasto que ocurrió unos días antes.
  const [fecha, setFecha] = useState(fechaHoyISO())
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [ok, setOk] = useState(false)
  // Monto o descripción cargados: salir de la pantalla o de la pestaña pregunta (docs/73).
  const avisoSalida = useAvisoSalidaSinGuardar(monto.trim() !== '' || descripcion.trim() !== '')

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    setOk(false)

    const montoNum = Number(monto)
    if (!montoNum || montoNum <= 0) {
      setError('Ingresá un monto mayor a cero.')
      return
    }
    if (!descripcion.trim()) {
      setError('La descripción es obligatoria.')
      return
    }
    if (!fecha) {
      setError('La fecha del egreso es obligatoria.')
      return
    }

    if (formaPago === 'transferencia' && !cuentaId) {
      setError('Elegí de qué cuenta sale la transferencia: Mercado Pago o Galicia.')
      return
    }

    setSaving(true)
    const { error: rpcError } = await registrarEgresoGeneral(supabase, {
      categoria,
      monto: montoNum,
      descripcion: descripcion.trim(),
      formaPago,
      origen: 'general',
      fecha,
      cuentaId: formaPago === 'transferencia' ? cuentaId : null,
    })
    setSaving(false)

    if (rpcError) {
      setError(friendlyError(rpcError))
      return
    }
    setMonto('')
    setDescripcion('')
    setFecha(fechaHoyISO())
    setCuentaId('')
    setOk(true)
  }

  return (
    <>
    <form onKeyDown={enterComoTab} onSubmit={handleSubmit} className="rounded-lg border border-line p-4">
      <p className="font-sans text-label-bold text-ink-soft">Registrar egreso general</p>
      <p className="mt-1 font-sans text-body-md text-ink-soft">Sueldo, servicio u otro gasto sin proveedor.</p>
      {/* Orden de un comprobante de gasto: cuándo, qué tipo, de qué se trata (obligatoria, ancha) y
          recién después cuánto y cómo se pagó. 1 columna en pantallas chicas, 2 en md, 4 desde xl. */}
      <div className="mt-3 grid grid-cols-1 gap-stack-md md:grid-cols-2 xl:grid-cols-4">
        <Field label="Fecha">
          <input type="date" value={fecha} onChange={(e) => setFecha(e.target.value)} className={inputClass} />
        </Field>
        <Field label="Categoría">
          <select value={categoria} onChange={(e) => setCategoria(e.target.value as CategoriaEgreso)} className={selectClass}>
            {CATEGORIAS_EGRESO_GENERAL.map((c) => (
              <option key={c} value={c}>
                {CATEGORIA_EGRESO_LABEL[c]}
              </option>
            ))}
          </select>
        </Field>
        <div className="md:col-span-2">
          <Field label="Descripción">
            <input
              value={descripcion}
              onChange={(e) => setDescripcion(e.target.value)}
              placeholder="Ej: Sueldo de septiembre, factura de luz"
              className={`${inputClass} w-full`}
            />
          </Field>
        </div>
        <Field label="Monto">
          <MontoInput value={monto} onChange={setMonto} />
        </Field>
        <Field label="Forma de pago">
          <select value={formaPago} onChange={(e) => setFormaPago(e.target.value as FormaPagoEgreso)} className={selectClass}>
            {FORMAS_PAGO_EGRESO.map((f) => (
              <option key={f} value={f}>
                {FORMA_PAGO_EGRESO_LABEL[f]}
              </option>
            ))}
          </select>
        </Field>
      </div>

      {formaPago === 'transferencia' && (cuentasQ.data?.length ?? 0) > 0 && (
        <div className="mt-3">
          <SelectorCuentaTransferencia
            cuentas={cuentasQ.data ?? []}
            value={cuentaId}
            onChange={setCuentaId}
            etiquetaAria="Cuenta de la que sale la transferencia"
          />
        </div>
      )}

      {error && (
        <div className="mt-3">
          <ErrorText>{error}</ErrorText>
        </div>
      )}

      {ok && (
        <p className="mt-3 rounded bg-success/10 px-4 py-3 font-sans text-body-md text-success">
          Egreso registrado — mirá el historial para confirmarlo.
        </p>
      )}

      <div className="mt-3 flex justify-end">
        <button
          type="submit"
          disabled={saving}
          className="rounded bg-accent px-4 py-3 font-sans text-label-bold text-white transition hover:bg-accent-dark disabled:opacity-60"
        >
          {saving ? 'Guardando...' : 'Registrar egreso'}
        </button>
      </div>
    </form>
    {/* Fuera del <form>: el Enter del diálogo no tiene que pasar por Enter = Tab del formulario. */}
    {avisoSalida}
    </>
  )
}
