import { useId } from 'react'
import { formatCurrency } from '../../lib/format'
import { repartirCompensacion, totalElegido, type CandidatoCompensacion } from '../../lib/compensacion'
import { MONTO_INVALIDO, MontoInput } from './MontoInput'
import { Field, inputClass } from './FormField'
import { EstadoBadge } from './EstadoBadge'

// docs/76 — "Compensación" como medio en un pago a proveedor / cobro a cliente (y en Liquidar
// sueldo): se eligen comprobantes de LA OTRA cuenta de la misma persona y un monto (todo o una
// parte). No es plata: no mueve cuentas ni crea egresos.

export const montoCompensacion = (texto: string) =>
  texto === MONTO_INVALIDO ? NaN : texto.trim() === '' ? 0 : Number(texto)

type Props = {
  titulo: string // "Compensar con la cuenta corriente de GRION ALICIA"
  candidatos: CandidatoCompensacion[]
  cargando: boolean
  elegidos: Set<string>
  onElegidos: (ids: Set<string>) => void
  monto: string
  onMonto: (valor: string) => void
  // Lo máximo compensable del lado que se paga/cobra (lo que se debe en los comprobantes elegidos).
  tope: number
  topeLabel: string // "a pagar" / "a cobrar" / "sueldo"
  vacio: string
}

export function SeccionCompensacion({ titulo, candidatos, cargando, elegidos, onElegidos, monto, onMonto, tope, topeLabel, vacio }: Props) {
  const id = useId()
  const disponible = totalElegido(candidatos, elegidos)
  const maximo = Math.round(Math.min(disponible, Math.max(tope, 0)) * 100) / 100
  const montoNum = montoCompensacion(monto)
  const reparto = Number.isFinite(montoNum) ? repartirCompensacion(candidatos, elegidos, montoNum) : []
  const excede = Number.isFinite(montoNum) && Math.round(montoNum * 100) > Math.round(maximo * 100)

  function toggle(cid: string) {
    const next = new Set(elegidos)
    if (next.has(cid)) next.delete(cid)
    else next.add(cid)
    onElegidos(next)
  }

  return (
    <section aria-labelledby={`${id}-titulo`} className="flex flex-col gap-stack-sm rounded-lg border border-line p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 id={`${id}-titulo`} className="font-sans text-label-bold text-ink">
          {titulo}
        </h3>
        <span className="font-sans text-label-md text-ink-soft">No es plata: no mueve la caja ni crea egresos</span>
      </div>

      {cargando ? (
        <p className="font-sans text-body-md text-ink-soft">Cargando comprobantes...</p>
      ) : candidatos.length === 0 ? (
        <p className="font-sans text-body-md text-ink-soft">{vacio}</p>
      ) : (
        <>
          <ul className="flex max-h-[11rem] flex-col overflow-y-auto rounded border border-line">
            {candidatos.map((c) => {
              const fila = reparto.find((r) => r.candidato.id === c.id)
              return (
                <li key={c.id} className="flex items-center gap-3 border-b border-line px-3 py-2 last:border-0">
                  <input
                    id={`${id}-${c.id}`}
                    type="checkbox"
                    checked={elegidos.has(c.id)}
                    onChange={() => toggle(c.id)}
                    className="h-4 w-4 accent-accent"
                  />
                  <label htmlFor={`${id}-${c.id}`} className="min-w-0 flex-1 font-sans text-body-md text-ink [overflow-wrap:anywhere]">
                    {c.etiqueta}
                    <span className="block text-label-md text-ink-soft">{c.detalle}</span>
                  </label>
                  <span className="shrink-0 text-right font-sans text-body-md tabular-nums text-ink">
                    {formatCurrency(c.saldo)}
                    {fila && (
                      <span className="block text-label-md text-ink-soft">
                        {fila.queda > 0 ? `compensa ${formatCurrency(fila.aplica)}` : 'se cancela'}
                      </span>
                    )}
                  </span>
                  {fila && (fila.queda > 0 ? <EstadoBadge variant="amber">Parcial</EstadoBadge> : <EstadoBadge variant="green">Total</EstadoBadge>)}
                </li>
              )
            })}
          </ul>
          <div className="flex flex-wrap items-end gap-stack-sm">
            <div className="w-56">
              <Field label="Monto a compensar" hint={`Máximo ${formatCurrency(maximo)} (elegido ${formatCurrency(disponible)}, ${topeLabel} ${formatCurrency(Math.max(tope, 0))})`}>
                <MontoInput value={monto} onChange={onMonto} className={`${inputClass} text-right tabular-nums`} />
              </Field>
            </div>
            <button
              type="button"
              onClick={() => onMonto(String(maximo))}
              disabled={maximo <= 0}
              className="mb-1 rounded border border-accent px-3 py-2 font-sans text-label-bold text-accent-darker transition hover:bg-accent-light disabled:opacity-50"
            >
              Compensar el máximo
            </button>
            {montoNum > 0 && (
              <button
                type="button"
                onClick={() => onMonto('')}
                className="mb-1 rounded px-3 py-2 font-sans text-label-bold text-ink-soft hover:bg-bg"
              >
                No compensar
              </button>
            )}
          </div>
          {excede && (
            <p role="alert" className="font-sans text-body-md text-error">
              No se puede compensar más de {formatCurrency(maximo)}.
            </p>
          )}
        </>
      )}
    </section>
  )
}

// El tope que valida el formulario (mismo cálculo que muestra la sección).
export function maximoCompensable(candidatos: CandidatoCompensacion[], elegidos: Set<string>, tope: number) {
  return Math.round(Math.min(totalElegido(candidatos, elegidos), Math.max(tope, 0)) * 100) / 100
}
