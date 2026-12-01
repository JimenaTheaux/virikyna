import { useId, useMemo, useState, type FormEvent } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { ErrorRegistrarPago, FORMA_PAGO_EGRESO_LABEL } from '../../lib/facturasCompra'
import { useLiquidarSueldo, useVentasParaCompensar, totalElegido, type LiquidarSueldoResultado } from '../../lib/compensacion'
import { diferenciaMedios, validarMedios } from '../../lib/mediosPago'
import { fechaHoyISO, formatCurrency } from '../../lib/format'
import { friendlyError, mensajeErrorGuardado } from '../../lib/supabaseErrors'
import { useEnterComoTab } from '../../lib/useEnterComoTab'
import { Modal } from './Modal'
import { ConfirmDialog } from './ConfirmDialog'
import { useCuentasTransferencia } from '../../lib/cuentasTransferencia'
import { ConfirmarPagoDialog, mediosParaConfirmar } from './ConfirmarPagoDialog'
import { MediosPagoEditor, ResumenMedios, useMediosPago } from './MediosPagoEditor'
import { MONTO_INVALIDO, MontoInput } from './MontoInput'
import { Field, ErrorText, inputClass, selectClass } from './FormField'
import { maximoCompensable, montoCompensacion, SeccionCompensacion } from './SeccionCompensacion'

type Props = {
  supabase: SupabaseClient
  proveedorId: string
  proveedorNombre: string
  clienteId: string
  onClose: () => void
  onLiquidado: (r: LiquidarSueldoResultado) => void
}

const CONCEPTOS = ['Sueldo', 'Aguinaldo', 'Vacaciones', 'Adelanto'] as const
const montoTexto = (n: number) => (Math.round(n * 100) / 100).toFixed(2).replace(/\.00$/, '')
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre']

// Mes anterior al de hoy (el sueldo de noviembre se paga a principios de diciembre).
function mesAnterior(): string {
  const [a, m] = fechaHoyISO().slice(0, 7).split('-').map(Number)
  return m === 1 ? `${a - 1}-12` : `${a}-${String(m - 1).padStart(2, '0')}`
}
const nombreMes = (aaaamm: string) => {
  const [a, m] = aaaamm.split('-').map(Number)
  return m ? `${MESES[m - 1]} ${a}` : ''
}

// docs/76 — Liquidar sueldo de una dueña o empleada en un solo paso: genera el comprobante X de
// servicios ("Sueldo 11/2026"), compensa lo que deba en su cuenta corriente (consumo interno y
// otras ventas) y paga el resto con uno o varios medios. El pago queda como egreso de categoría
// Sueldo. Lo que no se compensa ni se paga queda pendiente en su cuenta de proveedor.
export function LiquidarSueldoModal({ supabase, proveedorId, proveedorNombre, clienteId, onClose, onLiquidado }: Props) {
  const formId = useId()
  const enterComoTab = useEnterComoTab()
  const mutation = useLiquidarSueldo(supabase)
  const ventasQ = useVentasParaCompensar(supabase, clienteId)
  const candidatos = useMemo(() => ventasQ.data ?? [], [ventasQ.data])

  const [concepto, setConcepto] = useState<string>('Sueldo')
  const [mes, setMes] = useState(mesAnterior())
  const [fecha, setFecha] = useState(fechaHoyISO())
  const [sueldo, setSueldo] = useState('')
  const [nota, setNota] = useState('')
  const [elegidosState, setElegidos] = useState<Set<string> | null>(null)
  const elegidos = useMemo(() => elegidosState ?? new Set(candidatos.map((c) => c.id)), [elegidosState, candidatos])
  // compensación y "se paga ahora" son automáticos hasta que se tocan a mano (null = automático):
  // por defecto descuenta todo lo que debe (hasta el sueldo) y paga el resto.
  const [compManual, setCompManual] = useState<string | null>(null)
  const [aPagarManual, setAPagarManual] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [dirty, setDirty] = useState(false)
  const [confirmCerrar, setConfirmCerrar] = useState(false)
  const [confirmar, setConfirmar] = useState(false)

  const sueldoNum = sueldo.trim() === '' || sueldo === MONTO_INVALIDO ? NaN : Number(sueldo)
  const compAuto = Number.isFinite(sueldoNum) ? Math.min(totalElegido(candidatos, elegidos), sueldoNum) : 0
  const compMonto = compManual ?? (compAuto > 0 ? montoTexto(compAuto) : '')
  const compNum = montoCompensacion(compMonto)
  const compValido = Number.isFinite(compNum) ? compNum : 0
  const maxComp = maximoCompensable(candidatos, elegidos, Number.isFinite(sueldoNum) ? sueldoNum : 0)
  const aPagar = aPagarManual ?? (Number.isFinite(sueldoNum) ? montoTexto(Math.max(sueldoNum - compValido, 0)) : '')
  const aPagarNum = aPagar.trim() === '' ? 0 : aPagar === MONTO_INVALIDO ? NaN : Number(aPagar)
  const pendiente = Number.isFinite(sueldoNum) && Number.isFinite(aPagarNum)
    ? Math.round((sueldoNum - compValido - aPagarNum) * 100) / 100
    : NaN
  const { medios, cambiar: cambiarMedios } = useMediosPago(aPagar, 'transferencia')
  const cuentasQ = useCuentasTransferencia(supabase) // docs/77
  const hayPlata = Number.isFinite(aPagarNum) && aPagarNum > 0
  const mediosNoCierran = hayPlata && diferenciaMedios(aPagarNum, medios).estado !== 'cierra'

  // Cambiar el sueldo o lo compensado vuelve a calcular "se paga ahora" (el resto).
  function cambiarSueldo(v: string) {
    setDirty(true)
    setSueldo(v)
    setAPagarManual(null)
  }
  function cambiarComp(v: string) {
    setDirty(true)
    setCompManual(v)
    setAPagarManual(null)
  }

  const numero = `${concepto.trim() || 'Sueldo'} ${mes.slice(5, 7)}/${mes.slice(0, 4)}`

  function pedirCierre() {
    if (dirty) setConfirmCerrar(true)
    else onClose()
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    const invalido = !concepto.trim()
      ? 'Elegí el concepto.'
      : !/^\d{4}-\d{2}$/.test(mes)
        ? 'Elegí el mes que se liquida.'
        : !Number.isFinite(sueldoNum) || sueldoNum <= 0
          ? 'Ingresá el monto del sueldo.'
          : !Number.isFinite(compNum)
            ? 'Revisá el monto a compensar: no es un monto válido.'
            : Math.round(compValido * 100) > Math.round(maxComp * 100)
              ? `No se puede compensar más de ${formatCurrency(maxComp)}.`
              : !Number.isFinite(aPagarNum) || aPagarNum < 0
                ? 'Revisá lo que se paga ahora: no es un monto válido.'
                : pendiente < 0
                  ? `Lo compensado más lo pagado supera el ${concepto.toLowerCase()} (${formatCurrency(sueldoNum)}).`
                  : !fecha
                    ? 'Ingresá la fecha.'
                    : hayPlata
                      ? validarMedios(medios, aPagarNum, { fechaPagoProveedor: fecha, exigirCuenta: 'sale' })
                      : null
    if (invalido) {
      setError(invalido)
      return
    }
    setConfirmar(true)
  }

  async function guardar() {
    setError(null)
    try {
      const r = await mutation.mutateAsync({
        proveedorId,
        clienteId,
        periodo: mes,
        concepto,
        monto: sueldoNum,
        fecha,
        medios: hayPlata ? medios : [],
        compensacion: compValido > 0 ? { monto: compValido, ventaIds: [...elegidos] } : null,
        nota,
      })
      onLiquidado(r)
    } catch (err) {
      setConfirmar(false)
      setError(
        err instanceof ErrorRegistrarPago
          ? mensajeErrorGuardado(err.causa, err.status, 'liquidar el sueldo', 'los datos siguen acá')
          : friendlyError(err as Error),
      )
    }
  }

  return (
    <Modal
      title="Liquidar sueldo"
      onClose={pedirCierre}
      widthClassName="max-w-[720px]"
      cambiosSinGuardar={dirty}
      footer={
        <div className="flex items-center justify-end gap-3">
          {hayPlata && <ResumenMedios medios={medios} total={aPagarNum} className="mr-auto" />}
          <button type="button" onClick={pedirCierre} className="rounded px-4 py-3 font-sans text-label-bold text-ink-soft hover:bg-bg">
            Cancelar
          </button>
          <button
            type="submit"
            form={formId}
            disabled={mutation.isPending || mediosNoCierran}
            className="rounded bg-accent px-4 py-3 font-sans text-label-bold text-white transition hover:bg-accent-dark disabled:opacity-60"
          >
            {mutation.isPending ? 'Guardando...' : 'Liquidar'}
          </button>
        </div>
      }
    >
      <form id={formId} onSubmit={handleSubmit} onChangeCapture={() => setDirty(true)} onKeyDown={enterComoTab} className="flex flex-col gap-stack-md">
        <p className="font-sans text-body-md text-ink-soft">
          Para: <span className="text-ink">{proveedorNombre}</span>
          <span className="mx-2" aria-hidden="true">·</span>
          Sale de: <span className="text-ink">Caja Gestión</span>
        </p>

        <div className="grid grid-cols-3 gap-stack-sm">
          <Field label="Concepto">
            <select value={concepto} onChange={(e) => setConcepto(e.target.value)} className={selectClass}>
              {CONCEPTOS.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Mes que se liquida">
            <input type="month" value={mes} onChange={(e) => setMes(e.target.value)} className={inputClass} />
          </Field>
          <Field label="Fecha de pago">
            <input type="date" value={fecha} max={fechaHoyISO()} onChange={(e) => setFecha(e.target.value)} className={inputClass} />
          </Field>
        </div>

        <div className="w-64">
          <Field label={`Monto del ${concepto.toLowerCase()}`} hint={`Se genera el comprobante X "${numero}"`}>
            <MontoInput data-autofocus value={sueldo} onChange={cambiarSueldo} className={`${inputClass} text-right tabular-nums`} />
          </Field>
        </div>

        <SeccionCompensacion
          titulo="Descontar lo que debe en su cuenta corriente"
          candidatos={candidatos}
          cargando={ventasQ.isPending}
          elegidos={elegidos}
          onElegidos={(ids) => {
            setDirty(true)
            setElegidos(ids)
            setCompManual(null)
            setAPagarManual(null)
          }}
          monto={compMonto}
          onMonto={cambiarComp}
          tope={Number.isFinite(sueldoNum) ? sueldoNum : 0}
          topeLabel="sueldo"
          vacio="No debe nada en su cuenta corriente: no hay nada para descontar."
        />

        <div className="w-64">
          <Field label="Se paga ahora" hint="Lo que no se paga queda pendiente en su cuenta">
            <MontoInput
              value={aPagar}
              onChange={(v) => {
                setDirty(true)
                setAPagarManual(v)
              }}
              className={`${inputClass} text-right tabular-nums`}
            />
          </Field>
        </div>

        {hayPlata && (
          <MediosPagoEditor medios={medios} onChange={cambiarMedios} total={aPagarNum} fechaPago={fecha} conResumen={false} cuentas={cuentasQ.data} />
        )}

        <Field label="Nota (opcional)">
          <input value={nota} onChange={(e) => setNota(e.target.value)} maxLength={200} className={inputClass} />
        </Field>

        <dl className="grid grid-cols-[1fr_auto] gap-x-stack-md gap-y-1 rounded-lg bg-accent-light px-4 py-3 font-sans text-body-md text-accent-darker">
          <dt>{concepto} {nombreMes(mes)}</dt>
          <dd className="text-right tabular-nums">{Number.isFinite(sueldoNum) ? formatCurrency(sueldoNum) : '—'}</dd>
          <dt>− Descontado de la cuenta corriente</dt>
          <dd className="text-right tabular-nums">{formatCurrency(compValido)}</dd>
          <dt>− Se paga ahora (egreso de Sueldo)</dt>
          <dd className="text-right tabular-nums">{Number.isFinite(aPagarNum) ? formatCurrency(aPagarNum) : '—'}</dd>
          <dt className="font-semibold">Queda pendiente de pago</dt>
          <dd className={`text-right font-semibold tabular-nums ${pendiente < 0 ? 'text-error' : ''}`}>
            {Number.isFinite(pendiente) ? formatCurrency(pendiente) : '—'}
          </dd>
        </dl>

        {error && <ErrorText>{error}</ErrorText>}
      </form>

      {confirmCerrar && (
        <ConfirmDialog
          title="Cerrar sin guardar"
          mensaje="Hay cambios sin guardar en este formulario. ¿Querés cerrar de todos modos?"
          confirmLabel="Cerrar sin guardar"
          onCancel={() => setConfirmCerrar(false)}
          onConfirm={onClose}
        />
      )}

      {confirmar && (
        <ConfirmarPagoDialog
          titulo="Confirmar liquidación"
          confirmLabel="Liquidar"
          titularLabel="Para"
          titular={proveedorNombre}
          total={sueldoNum}
          fecha={fecha}
          origen="Caja Gestión"
          medios={[
            ...(compValido > 0 ? [{ etiqueta: 'Descontado de la cuenta corriente (compensación)', monto: compValido, detalle: 'No es plata' }] : []),
            ...(hayPlata ? mediosParaConfirmar(medios, (m) => FORMA_PAGO_EGRESO_LABEL[m], cuentasQ.data) : []),
          ]}
          reparto={[
            { etiqueta: `Comprobante X "${numero}"`, aplica: Math.round((compValido + (hayPlata ? aPagarNum : 0)) * 100) / 100, queda: pendiente },
          ]}
          nota={nota.trim() || undefined}
          confirmando={mutation.isPending}
          onVolver={() => setConfirmar(false)}
          onConfirmar={() => void guardar()}
        />
      )}
    </Modal>
  )
}
