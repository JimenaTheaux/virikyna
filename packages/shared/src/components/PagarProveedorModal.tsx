import { useId, useMemo, useState, type FormEvent } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { FacturaCompraSaldo, FormaPagoEgreso, OrigenEgreso } from '../../types/database'
import {
  ajusteRedondeoNumero,
  CAJA_ORIGEN_LABEL,
  ErrorRegistrarPago,
  esCheque,
  etiquetaComprobanteCompra,
  FORMA_PAGO_EGRESO_LABEL,
  FORMAS_PAGO_EGRESO,
  useRegistrarPagoProveedorV2,
  useRegistrarPagoProveedorV3,
  validarPagoProveedor,
} from '../../lib/facturasCompra'
import { diferenciaMedios, totalMedios, validarMedios } from '../../lib/mediosPago'
import { diferenciaParaAjuste, simularRepartoPago } from '../../lib/repartoPagoProveedor'
import { CampoAjusteRedondeo } from './CampoAjusteRedondeo'
import { MediosPagoEditor, ResumenMedios, useMediosPago } from './MediosPagoEditor'
import { fechaHoyISO, formatCurrency, formatFechaCorta } from '../../lib/format'
import { friendlyError, mensajeErrorGuardado } from '../../lib/supabaseErrors'
import { useEnterComoTab } from '../../lib/useEnterComoTab'
import { Modal } from './Modal'
import { ConfirmDialog } from './ConfirmDialog'
import { useCuentasTransferencia } from '../../lib/cuentasTransferencia'
import { ConfirmarPagoDialog, mediosParaConfirmar, type FilaRepartoConfirmacion } from './ConfirmarPagoDialog'
import { MONTO_INVALIDO, MontoInput } from './MontoInput'
import { Field, ErrorText, inputClass, selectClass } from './FormField'
import { EstadoBadge } from './EstadoBadge'
import { useRegistrarPagoProveedorV4, useVentasParaCompensar, useVinculoProveedor } from '../../lib/compensacion'
import { maximoCompensable, montoCompensacion, SeccionCompensacion } from './SeccionCompensacion'

type Props = {
  supabase: SupabaseClient
  proveedorId: string
  proveedorNombre: string
  comprobantes: FacturaCompraSaldo[] // todos los del proveedor: la vista previa necesita los pendientes
  facturaIds: string[] // vacío = se aplica a los más viejos
  notaCreditoIds: string[]
  origen: OrigenEgreso
  aCuenta?: number // docs/52: pagos del proveedor sin comprobante, para avisar antes de pagar de nuevo
  onAplicarACuenta?: () => void // sin esto el aviso no ofrece aplicar
  // docs/69: lo que falta cancelar del saldo inicial. Lo que sobra del pago (a cuenta) lo cancela
  // primero; sin selección, también se suma al monto precargado.
  saldoInicialPendiente?: number
  // Bandeja (docs/73): abierto como documento (PagoProveedorDocumento) se puede minimizar.
  minimizable?: boolean
  onClose: () => void
  onPagado: () => void
}

const montoTexto = (n: number) => (Math.round(n * 100) / 100).toFixed(2).replace(/\.00$/, '')

// Pago a proveedor desde la cuenta corriente (docs/31): uno o varios comprobantes, con o sin
// notas de crédito. La vista previa del reparto sale de simularRepartoPago (espejo del RPC
// registrar_pago_proveedor_v2); la escritura es una sola llamada al RPC, que vuelve a validar todo.
// Desde Gestión (origen 'general') el pago puede tener varios medios (docs/65, v3); desde Local
// sigue siendo un solo medio (v2) — los pagos con cheques se registran en Gestión.
export function PagarProveedorModal({
  supabase,
  proveedorId,
  proveedorNombre,
  comprobantes,
  facturaIds,
  notaCreditoIds,
  origen,
  aCuenta = 0,
  onAplicarACuenta,
  saldoInicialPendiente = 0,
  minimizable,
  onClose,
  onPagado,
}: Props) {
  const conSeleccion = facturaIds.length > 0
  const hayNotas = notaCreditoIds.length > 0
  const porId = useMemo(() => new Map(comprobantes.map((c) => [c.id, c])), [comprobantes])

  // Monto precargado: lo que queda tras las NC (con selección) o todo lo pendiente (sin selección).
  const aPagar = useMemo(
    () => simularRepartoPago({ comprobantes, facturaIds, notaCreditoIds, monto: 0 }).restanteTrasNotas,
    [comprobantes, facturaIds, notaCreditoIds],
  )

  // Sin selección, "todo lo pendiente" incluye lo que falta del saldo inicial (docs/69).
  const [monto, setMonto] = useState(montoTexto(conSeleccion ? aPagar : aPagar + saldoInicialPendiente))
  const [formaPago, setFormaPago] = useState<FormaPagoEgreso>('efectivo')
  const [chequeNumero, setChequeNumero] = useState('')
  const [chequeFechaSalida, setChequeFechaSalida] = useState(fechaHoyISO())
  const [chequeFechaVencimiento, setChequeFechaVencimiento] = useState('')
  const [fecha, setFecha] = useState(fechaHoyISO())
  const [nota, setNota] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [dirty, setDirty] = useState(false)
  const [confirmCerrar, setConfirmCerrar] = useState(false)
  const formId = useId()
  const avisoId = useId()

  const variosMedios = origen === 'general'
  const mutationV2 = useRegistrarPagoProveedorV2(supabase)
  const mutationV3 = useRegistrarPagoProveedorV3(supabase)
  const mutationV4 = useRegistrarPagoProveedorV4(supabase)
  const guardando = mutationV2.isPending || mutationV3.isPending || mutationV4.isPending

  // docs/76: compensación con la cuenta corriente del cliente vinculado (solo Gestión).
  const vinculoQ = useVinculoProveedor(supabase, proveedorId, variosMedios)
  const vinculo = vinculoQ.data ?? null
  const ventasCompQ = useVentasParaCompensar(supabase, vinculo?.clienteId ?? null)
  const candidatosComp = useMemo(() => ventasCompQ.data ?? [], [ventasCompQ.data])
  const [compElegidos, setCompElegidos] = useState<Set<string> | null>(null)
  const elegidosComp = useMemo(() => compElegidos ?? new Set(candidatosComp.map((c) => c.id)), [compElegidos, candidatosComp])
  const [compMonto, setCompMonto] = useState('')
  const compNum = montoCompensacion(compMonto)
  const compValido = Number.isFinite(compNum) ? compNum : 0
  const maxComp = maximoCompensable(candidatosComp, elegidosComp, aPagar)
  const compExcede = Math.round(compValido * 100) > Math.round(maxComp * 100)
  // Al compensar, el total en plata baja a lo que falta (se puede volver a cambiar a mano).
  function cambiarCompensacion(valor: string) {
    setDirty(true)
    setCompMonto(valor)
    const n = montoCompensacion(valor)
    if (Number.isFinite(n)) setMonto(montoTexto(Math.max(aPagar - n, 0)))
  }

  const { medios, cambiar: cambiarMedios } = useMediosPago(monto)
  // docs/77: desde Gestión la transferencia elige Mercado Pago o Galicia.
  const cuentasQ = useCuentasTransferencia(supabase, variosMedios)
  const montoNum = monto.trim() === '' ? NaN : Number(monto)
  // docs/71: ajuste por redondeo con signo. Lo que cancela el pago = plata + ajuste (no es plata).
  const [ajuste, setAjuste] = useState('')
  const ajusteNum = ajusteRedondeoNumero(ajuste)
  const soloCredito = hayNotas && montoNum === 0 && compValido === 0
  // Sin plata: solo NC, un ajuste solo (centavos que quedaron) o solo compensación. No hay medios ni egreso.
  const sinPlata = montoNum === 0 && (hayNotas || ajusteNum > 0 || compValido > 0)
  // Con varios medios no se guarda hasta que sumen el total del pago.
  const mediosNoCierran =
    variosMedios && !sinPlata && Number.isFinite(montoNum) && diferenciaMedios(montoNum, medios).estado !== 'cierra'

  const reparto = useMemo(
    () =>
      simularRepartoPago({
        comprobantes,
        facturaIds,
        notaCreditoIds,
        // docs/76: la compensación cancela primero, más viejos primero, igual que la plata: el
        // reparto por comprobante es el mismo que con plata + compensación juntas.
        monto: (Number.isFinite(montoNum) ? montoNum : 0) + compValido,
        ajuste: ajusteNum,
      }),
    [comprobantes, facturaIds, notaCreditoIds, montoNum, ajusteNum, compValido],
  )
  // Con varios medios la plata que sale es lo que suman los medios (los cheques), no el "Total del
  // pago" escrito a mano: el ajuste se calcula contra esa suma, y "Ajustar la diferencia" además
  // lleva el total a la suma para que el pago cierre (pedido de Alicia, 13/11: total precargado con
  // la deuda, cheques que suman $ 1,10 más → el botón quedaba gris y el pago no cerraba).
  const sumaMedios = totalMedios(medios)
  const plataPorMedios = variosMedios && !sinPlata && sumaMedios > 0
  const plata = plataPorMedios ? sumaMedios : montoNum
  const totalDistintoDeMedios =
    plataPorMedios && (!Number.isFinite(montoNum) || Math.round(montoNum * 100) !== Math.round(sumaMedios * 100))
  const diferencia = diferenciaParaAjuste(aPagar, (Number.isFinite(plata) ? plata : 0) + compValido)
  // docs/69: el sobrante (a cuenta) cancela primero el saldo inicial, como la vista de la base.
  const cancelaSaldoInicial = Math.min(Math.round(reparto.aCuenta * 100), Math.round(Math.max(saldoInicialPendiente, 0) * 100)) / 100
  const quedaACuenta = (Math.round(reparto.aCuenta * 100) - Math.round(cancelaSaldoInicial * 100)) / 100

  const [confirmar, setConfirmar] = useState(false)
  const enterComoTab = useEnterComoTab()

  // Una fila por comprobante alcanzado: cuánto le llega de NC y de plata, y cómo queda.
  const filasPreview = useMemo(() => {
    const porComprobante = new Map<string, { nc: number; pago: number }>()
    for (const a of reparto.aplicaciones) {
      const fila = porComprobante.get(a.comprobanteId) ?? { nc: 0, pago: 0 }
      if (a.fuente === 'nota_credito') fila.nc += a.monto
      else fila.pago += a.monto
      porComprobante.set(a.comprobanteId, fila)
    }
    return Array.from(porComprobante.entries()).map(([id, { nc, pago }]) => ({
      comprobante: porId.get(id)!,
      nc,
      pago,
      saldoFinal: reparto.saldoFinal.get(id) ?? 0,
    }))
  }, [reparto, porId])

  function pedirCierre() {
    if (dirty) setConfirmCerrar(true)
    else onClose()
  }

  // Valida y abre la confirmación; recién "Confirmar pago" guarda (guardar()).
  function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError(null)

    const invalido = ajuste === MONTO_INVALIDO
      ? 'Revisá el ajuste por redondeo: no es un monto válido.'
      : !Number.isFinite(compNum)
      ? 'Revisá el monto a compensar: no es un monto válido.'
      : compExcede
      ? `No se puede compensar más de ${formatCurrency(maxComp)}.`
      : variosMedios
      ? !Number.isFinite(montoNum) || montoNum < 0
        ? 'Ingresá un monto válido.'
        : montoNum === 0 && !hayNotas && ajusteNum <= 0 && compValido <= 0
          ? 'Ingresá un monto mayor a cero.'
          : sinPlata
            ? null
            : validarMedios(medios, montoNum, { fechaPagoProveedor: fecha, exigirCuenta: 'sale' })
      : validarPagoProveedor({
          monto: montoNum,
          formaPago,
          permiteMontoCero: hayNotas || ajusteNum > 0,
          chequeNumero,
          chequeFechaSalida,
          chequeFechaVencimiento,
        })
    if (invalido) {
      setError(invalido)
      return
    }
    if (reparto.error) {
      setError(reparto.error)
      return
    }
    if (!fecha) {
      setError('Ingresá la fecha del pago.')
      return
    }
    setConfirmar(true)
  }

  async function guardar() {
    setError(null)
    try {
      if (variosMedios && compValido > 0) {
        // docs/76: compensación + plata en una sola transacción.
        await mutationV4.mutateAsync({
          proveedorId,
          clienteId: vinculo?.clienteId ?? null,
          monto: montoNum,
          medios: sinPlata ? [] : medios,
          facturaIds,
          notaCreditoIds,
          origen,
          fecha,
          nota,
          ajusteRedondeo: ajusteNum,
          compensacion: { monto: compValido, ventaIds: [...elegidosComp] },
        })
      } else if (variosMedios) {
        await mutationV3.mutateAsync({
          proveedorId,
          monto: montoNum,
          medios: sinPlata ? [] : medios,
          facturaIds,
          notaCreditoIds,
          origen,
          fecha,
          nota,
          ajusteRedondeo: ajusteNum,
        })
      } else {
        await mutationV2.mutateAsync({
          proveedorId,
          monto: montoNum,
          formaPago,
          facturaIds,
          notaCreditoIds,
          origen,
          fecha,
          nota,
          chequeNumero,
          chequeFechaSalida,
          chequeFechaVencimiento,
          ajusteRedondeo: ajusteNum,
        })
      }
      onPagado()
    } catch (err) {
      setConfirmar(false)
      setError(
        err instanceof ErrorRegistrarPago
          ? mensajeErrorGuardado(err.causa, err.status, 'registrar el pago', 'los datos siguen acá')
          : friendlyError(err as Error),
      )
    }
  }

  return (
    <Modal
      title="Registrar pago a proveedor"
      onClose={pedirCierre}
      widthClassName={variosMedios ? 'max-w-[720px]' : 'max-w-[640px]'}
      cambiosSinGuardar={dirty}
      minimizable={minimizable}
      etiquetaBandeja={`Pago · ${proveedorNombre}`}
      footer={
        <div className="flex items-center justify-end gap-3">
          {variosMedios && !sinPlata && <ResumenMedios medios={medios} total={montoNum} className="mr-auto" />}
          <button
            type="button"
            onClick={pedirCierre}
            className="rounded px-4 py-3 font-sans text-label-bold text-ink-soft hover:bg-bg"
          >
            Cancelar
          </button>
          <button
            type="submit"
            form={formId}
            disabled={guardando || Boolean(reparto.error) || mediosNoCierran || compExcede}
            className="rounded bg-accent px-4 py-3 font-sans text-label-bold text-white transition hover:bg-accent-dark disabled:opacity-60"
          >
            {guardando
              ? 'Guardando...'
              : soloCredito
                ? 'Aplicar crédito'
                : sinPlata && compValido > 0
                  ? 'Registrar compensación'
                  : sinPlata
                    ? 'Registrar ajuste'
                    : 'Registrar pago'}
          </button>
        </div>
      }
    >
      <form
        id={formId}
        onSubmit={handleSubmit}
        onChangeCapture={() => setDirty(true)}
        onKeyDown={enterComoTab}
        className="flex flex-col gap-stack-md"
      >
        <p className="font-sans text-body-md text-ink-soft">
          Proveedor: <span className="text-ink">{proveedorNombre}</span>
        </p>

        {aCuenta > 0 && (
          <div
            role="note"
            className="flex flex-wrap items-center justify-between gap-stack-sm rounded border border-accent bg-accent-light px-4 py-3"
          >
            <p className="font-sans text-body-md text-accent-darker">
              Este proveedor tiene <span className="font-semibold tabular-nums">{formatCurrency(aCuenta)}</span> a cuenta (pagos
              sin comprobante). Antes de registrar plata nueva, revisá si corresponde aplicarlos.
            </p>
            {onAplicarACuenta && (
              <button
                type="button"
                onClick={onAplicarACuenta}
                className="rounded border border-accent bg-surface px-3 py-2 font-sans text-label-bold text-accent-darker transition hover:bg-accent-light"
              >
                Aplicar a cuenta
              </button>
            )}
          </div>
        )}

        {!conSeleccion && (
          <p id={avisoId} className="rounded bg-accent-light px-4 py-3 font-sans text-body-md text-accent-darker">
            {saldoInicialPendiente > 0
              ? `Se aplica a los comprobantes más antiguos. Lo que sobre cancela el saldo inicial (falta ${formatCurrency(saldoInicialPendiente)}) y, después, queda a cuenta.`
              : 'Se aplica a los comprobantes más antiguos. Lo que sobre queda a cuenta del proveedor.'}
          </p>
        )}

        {vinculo && (
          <SeccionCompensacion
            titulo={`Compensar con la cuenta corriente de ${vinculo.clienteNombre} (cliente)`}
            candidatos={candidatosComp}
            cargando={ventasCompQ.isPending}
            elegidos={elegidosComp}
            onElegidos={(ids) => {
              setDirty(true)
              setCompElegidos(ids)
            }}
            monto={compMonto}
            onMonto={cambiarCompensacion}
            tope={aPagar}
            topeLabel="a pagar"
            vacio={`${vinculo.clienteNombre} no debe nada en su cuenta corriente.`}
          />
        )}

        <div className="grid grid-cols-2 gap-stack-sm">
          <Field
            label={variosMedios ? (compValido > 0 ? 'Total en plata' : 'Total del pago') : 'Monto'}
            hint={conSeleccion ? `A pagar: ${formatCurrency(aPagar)} — si pagás más, lo que sobre queda a cuenta` : undefined}
          >
            <MontoInput
              data-autofocus
              value={monto}
              onChange={setMonto}
              aria-describedby={!conSeleccion ? avisoId : undefined}
              className={`${inputClass} text-right tabular-nums`}
            />
          </Field>
          <Field label="Fecha del pago">
            <input type="date" value={fecha} onChange={(e) => setFecha(e.target.value)} className={inputClass} />
          </Field>
        </div>

        <CampoAjusteRedondeo
          value={ajuste}
          onChange={(v) => {
            setDirty(true)
            setAjuste(v)
          }}
          diferencia={diferencia}
          plata={plata}
          totalPorAjustar={totalDistintoDeMedios}
          onAjustar={plataPorMedios ? () => setMonto(montoTexto(sumaMedios)) : undefined}
        />

        {sinPlata ? (
          <p className="rounded bg-badge-green-bg px-4 py-3 font-sans text-body-md text-badge-green-text">
            {soloCredito
              ? 'Se aplica solo crédito de notas de crédito — no sale plata ni se registra un egreso.'
              : compValido > 0
                ? 'Solo compensación — no sale plata ni se registra un egreso.'
                : 'Ajuste por redondeo sin plata — no sale plata ni se registra un egreso.'}
          </p>
        ) : variosMedios ? (
          <MediosPagoEditor medios={medios} onChange={cambiarMedios} total={montoNum} fechaPago={fecha} conResumen={false} cuentas={cuentasQ.data} />
        ) : (
          <>
            <Field label="Forma de pago">
              <select
                value={formaPago}
                onChange={(e) => setFormaPago(e.target.value as FormaPagoEgreso)}
                className={selectClass}
              >
                {FORMAS_PAGO_EGRESO.map((f) => (
                  <option key={f} value={f}>
                    {FORMA_PAGO_EGRESO_LABEL[f]}
                  </option>
                ))}
              </select>
            </Field>

            {esCheque(formaPago) && (
              <div className="flex flex-col gap-stack-sm">
                <Field label="Nro. de cheque">
                  <input value={chequeNumero} onChange={(e) => setChequeNumero(e.target.value)} className={inputClass} />
                </Field>
                <div className="grid grid-cols-2 gap-stack-sm">
                  <Field label="Fecha de salida">
                    <input
                      type="date"
                      value={chequeFechaSalida}
                      onChange={(e) => setChequeFechaSalida(e.target.value)}
                      className={inputClass}
                    />
                  </Field>
                  <Field label="Fecha de vencimiento">
                    <input
                      type="date"
                      value={chequeFechaVencimiento}
                      onChange={(e) => setChequeFechaVencimiento(e.target.value)}
                      className={inputClass}
                    />
                  </Field>
                </div>
              </div>
            )}
          </>
        )}

        <Field label="Nota (opcional)">
          <input value={nota} onChange={(e) => setNota(e.target.value)} maxLength={200} className={inputClass} />
        </Field>

        <section aria-labelledby={`${formId}-preview`}>
          <h3 id={`${formId}-preview`} className="font-sans text-label-bold text-ink-soft">
            Cómo se reparte
          </h3>
          <div className="mt-2 overflow-hidden rounded-xl shadow-sm">
            <table className="w-full table-fixed text-left font-sans text-table-row">
              <colgroup>
                <col />
                <col className="w-[8.5rem]" />
                <col className="w-[8.5rem]" />
                <col className="w-[6.5rem]" />
              </colgroup>
              <thead>
                <tr className="bg-accent-light text-table-head uppercase text-accent-dark">
                  <th scope="col" className="px-3 py-2.5">Comprobante</th>
                  <th scope="col" className="px-3 py-2.5 text-right">Aplica</th>
                  <th scope="col" className="px-3 py-2.5 text-right">Queda</th>
                  <th scope="col" className="px-3 py-2.5">Estado</th>
                </tr>
              </thead>
              <tbody>
                {filasPreview.length === 0 && (
                  <tr>
                    <td colSpan={4} className="px-3 py-3 text-ink-soft">
                      {reparto.aCuenta > 0 ? 'No hay comprobantes pendientes.' : 'Ingresá un monto para ver el reparto.'}
                    </td>
                  </tr>
                )}
                {filasPreview.map(({ comprobante, nc, pago, saldoFinal }) => (
                  <tr key={comprobante.id} className="border-b border-table-divider last:border-0 even:bg-table-row-alt">
                    <td className="px-3 py-3 text-ink [overflow-wrap:anywhere]">
                      {etiquetaComprobanteCompra(comprobante)}
                      {nc > 0 && (
                        <span className="block text-ink-soft">
                          {formatCurrency(nc)} con nota de crédito{pago > 0 ? ` + ${formatCurrency(pago)} del pago` : ''}
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-3 text-right font-semibold tabular-nums text-ink">{formatCurrency(nc + pago)}</td>
                    <td className="px-3 py-3 text-right tabular-nums text-ink-soft">{formatCurrency(saldoFinal)}</td>
                    <td className="px-3 py-3">
                      {saldoFinal <= 0 ? (
                        <EstadoBadge variant="green">Pagada</EstadoBadge>
                      ) : (
                        <EstadoBadge variant="amber">Parcial</EstadoBadge>
                      )}
                    </td>
                  </tr>
                ))}
                {Array.from(reparto.creditoFinal.entries()).map(([id, queda]) => {
                  const notaCredito = porId.get(id)!
                  const usa = Number(notaCredito.credito_disponible) - queda
                  return (
                    <tr key={id} className="border-b border-table-divider last:border-0 even:bg-table-row-alt">
                      <td className="px-3 py-3 text-success [overflow-wrap:anywhere]">{etiquetaComprobanteCompra(notaCredito)}</td>
                      <td className="px-3 py-3 text-right font-semibold tabular-nums text-success">−{formatCurrency(usa)}</td>
                      <td className="px-3 py-3 text-right tabular-nums text-success">−{formatCurrency(queda)}</td>
                      <td className="px-3 py-3">
                        {queda <= 0 ? (
                          <EstadoBadge variant="neutral">Agotada</EstadoBadge>
                        ) : (
                          <EstadoBadge variant="green">Con crédito</EstadoBadge>
                        )}
                      </td>
                    </tr>
                  )
                })}
                {/* docs/69: lo que sobra cancela primero el saldo inicial; el resto queda a cuenta. */}
                {cancelaSaldoInicial > 0 && (
                  <tr className="border-b border-table-divider last:border-0 even:bg-table-row-alt">
                    <td className="px-3 py-3 text-ink">Saldo inicial</td>
                    <td className="px-3 py-3 text-right font-semibold tabular-nums text-ink">{formatCurrency(cancelaSaldoInicial)}</td>
                    <td className="px-3 py-3 text-right tabular-nums text-ink-soft">
                      {formatCurrency(saldoInicialPendiente - cancelaSaldoInicial)}
                    </td>
                    <td className="px-3 py-3">
                      {saldoInicialPendiente - cancelaSaldoInicial <= 0 ? (
                        <EstadoBadge variant="green">Cancelado</EstadoBadge>
                      ) : (
                        <EstadoBadge variant="amber">Parcial</EstadoBadge>
                      )}
                    </td>
                  </tr>
                )}
                {quedaACuenta > 0 && (
                  <tr className="border-b border-table-divider last:border-0 even:bg-table-row-alt">
                    <td className="px-3 py-3 text-ink">Queda a cuenta del proveedor</td>
                    <td className="px-3 py-3 text-right font-semibold tabular-nums text-ink">{formatCurrency(quedaACuenta)}</td>
                    <td className="px-3 py-3" />
                    <td className="px-3 py-3" />
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>

        {/* El botón queda deshabilitado mientras haya error en el reparto: el motivo tiene que verse. */}
        {reparto.error && Number.isFinite(montoNum) && !error && <ErrorText>{reparto.error}</ErrorText>}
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
          titulo={
            soloCredito
              ? 'Confirmar aplicación de crédito'
              : sinPlata && compValido > 0
                ? 'Confirmar compensación'
                : sinPlata
                  ? 'Confirmar ajuste'
                  : 'Confirmar pago'
          }
          confirmLabel={sinPlata ? 'Confirmar' : 'Confirmar pago'}
          titularLabel="Proveedor"
          titular={proveedorNombre}
          total={(Number.isFinite(montoNum) ? montoNum : 0) + compValido}
          ajuste={ajusteNum}
          fecha={fecha}
          origen={CAJA_ORIGEN_LABEL[origen]}
          medios={[
            ...(compValido > 0 && vinculo
              ? [
                  {
                    etiqueta: `Compensación con la cuenta de ${vinculo.clienteNombre}`,
                    monto: compValido,
                    detalle: 'No es plata: no sale de la caja',
                  },
                ]
              : []),
            ...(sinPlata
              ? []
              : variosMedios
                ? mediosParaConfirmar(medios, (m) => FORMA_PAGO_EGRESO_LABEL[m], cuentasQ.data)
                : [
                    {
                      etiqueta: FORMA_PAGO_EGRESO_LABEL[formaPago],
                      monto: montoNum,
                      detalle: esCheque(formaPago)
                        ? [chequeNumero.trim() && `N° ${chequeNumero.trim()}`, chequeFechaVencimiento && `vence el ${formatFechaCorta(chequeFechaVencimiento)}`]
                            .filter(Boolean)
                            .join(' · ') || undefined
                        : undefined,
                    },
                  ]),
          ]}
          reparto={[
            ...filasPreview.map<FilaRepartoConfirmacion>(({ comprobante, nc, pago, saldoFinal }) => ({
              etiqueta: etiquetaComprobanteCompra(comprobante),
              aplica: nc + pago,
              queda: saldoFinal,
            })),
            ...Array.from(reparto.creditoFinal.entries()).map<FilaRepartoConfirmacion>(([id, queda]) => ({
              etiqueta: `Usa crédito de ${etiquetaComprobanteCompra(porId.get(id)!)}`,
              aplica: Number(porId.get(id)!.credito_disponible) - queda,
              negativo: true,
            })),
            ...(cancelaSaldoInicial > 0
              ? [{ etiqueta: 'Saldo inicial', aplica: cancelaSaldoInicial, queda: saldoInicialPendiente - cancelaSaldoInicial }]
              : []),
            ...(quedaACuenta > 0 ? [{ etiqueta: 'Queda a cuenta del proveedor', aplica: quedaACuenta }] : []),
          ]}
          nota={nota.trim() || undefined}
          confirmando={guardando}
          onVolver={() => setConfirmar(false)}
          onConfirmar={() => void guardar()}
        />
      )}
    </Modal>
  )
}
