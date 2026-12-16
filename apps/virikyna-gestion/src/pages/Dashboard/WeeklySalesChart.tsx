import { useId } from 'react'
import { formatCurrency, formatCurrencyCompact, formatFechaCorta, hoyAR } from '@virikyna/shared'
import type { VentaDelDia } from './types'

type Props = {
  titulo: string
  dias: string[] // un día por barra, en orden (YYYY-MM-DD, hora AR)
  serie: VentaDelDia[] // filas de la RPC, ya agregadas por día
  hoy: string // YYYY-MM-DD en hora AR — su barra va resaltada
}

// Con más de 7 barras la etiqueta pasa de día de la semana a número de día; con más de 14 se
// sacan los montos de arriba de las barras (no entran) y queda el tooltip.
const MAX_BARRAS_DIA_SEMANA = 7
const MAX_BARRAS_CON_MONTO = 14

// Accesibilidad:
// - Las barras son solo visuales (aria-hidden). Para lector de pantalla va una tabla oculta (sr-only)
//   con fecha y total de cada día, y el resumen (total, día de más venta) en la descripción.
// - Colores con contraste ≥ 3:1 contra el blanco (WCAG 1.4.11): accent-dark (5,2:1) y el día
//   resaltado en accent-darker; el resaltado además va en negrita en la etiqueta, no solo por color.
export function WeeklySalesChart({ titulo, dias, serie: datos, hoy }: Props) {
  const idTitulo = useId()
  const idResumen = useId()
  const conMonto = dias.length <= MAX_BARRAS_CON_MONTO
  const fechaDeHoy = hoyAR(0)
  const cadaCuantas = Math.ceil(dias.length / 16) // cada cuántas barras va etiqueta en meses/rangos largos

  const serie = dias.map((fecha, i) => {
    const total = datos.find((d) => d.fecha === fecha)?.total ?? 0
    return {
      fecha,
      total,
      esHoy: fecha === hoy,
      diaSemana: new Date(`${fecha}T00:00:00`).toLocaleDateString('es-AR', { weekday: 'long' }),
      label:
        dias.length <= MAX_BARRAS_DIA_SEMANA
          ? new Date(`${fecha}T00:00:00`).toLocaleDateString('es-AR', { weekday: 'short' })
          : i % cadaCuantas === 0 || fecha === hoy
            ? String(Number(fecha.slice(8, 10)))
            : '',
    }
  })

  const max = Math.max(...serie.map((d) => d.total), 1)
  const total = serie.reduce((acc, d) => acc + d.total, 0)
  const mejor = serie.reduce<(typeof serie)[number] | null>((m, d) => (d.total > 0 && (!m || d.total > m.total) ? d : m), null)
  const resumen =
    total > 0
      ? `Total ${formatCurrency(total)} en ${dias.length} días. Día de más venta: ${mejor?.diaSemana} ${formatFechaCorta(mejor!.fecha)}, ${formatCurrency(mejor!.total)}.`
      : `Sin ventas en estos ${dias.length} días.`

  // Alto fijo (barras h-24, ~150 px en total): no se estira con la card ni con la ventana.
  return (
    <figure aria-labelledby={idTitulo} aria-describedby={idResumen}>
      <h2 id={idTitulo} className="font-sans text-label-bold uppercase text-ink-soft">
        {titulo}
      </h2>
      <p id={idResumen} className="sr-only">
        {resumen}
      </p>
      <div aria-hidden="true" className={`mt-2 flex items-end ${dias.length > MAX_BARRAS_CON_MONTO ? 'gap-1' : 'gap-3'}`}>
        {serie.map((dia) => (
          <div
            key={dia.fecha}
            className="flex min-w-0 flex-1 flex-col items-center gap-1"
            title={`${formatFechaCorta(dia.fecha)}: ${formatCurrency(dia.total)}`}
          >
            {conMonto && (
              <span className={`font-sans text-label-md ${dia.esHoy ? 'font-bold text-accent-darker' : 'text-ink-soft'}`}>
                {dia.total > 0 ? formatCurrencyCompact(dia.total) : ''}
              </span>
            )}
            <div className="flex h-24 w-full items-end">
              <div
                className={`w-full rounded-t ${dia.esHoy ? 'bg-accent-darker' : 'bg-accent-dark'}`}
                style={{ height: `${Math.max((dia.total / max) * 100, dia.total > 0 ? 4 : 1)}%` }}
              />
            </div>
            <span
              className={`h-[18px] font-sans text-label-md capitalize ${dia.esHoy ? 'font-bold text-accent-darker underline decoration-2 underline-offset-2' : 'text-ink-soft'}`}
            >
              {dia.label}
            </span>
          </div>
        ))}
      </div>
      {/* Los mismos datos en tabla, solo para lector de pantalla. */}
      <table className="sr-only">
        <caption>{titulo === 'Ventas por día' ? titulo : `Ventas por día, ${titulo.toLowerCase()}`}</caption>
        <thead>
          <tr>
            <th scope="col">Día</th>
            <th scope="col">Ventas</th>
          </tr>
        </thead>
        <tbody>
          {serie.map((dia) => (
            <tr key={dia.fecha}>
              <th scope="row">
                {dia.diaSemana} {formatFechaCorta(dia.fecha)}
                {dia.esHoy ? (dia.fecha === fechaDeHoy ? ' (hoy)' : ' (día elegido)') : ''}
              </th>
              <td>{formatCurrency(dia.total)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  )
}
