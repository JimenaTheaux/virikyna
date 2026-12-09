import { useId, useState, type FormEvent } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { FacturaCompraSaldo, FormaPagoCompra, TipoComprobanteCompra } from '../../types/database'
import {
  aAlicuotaIvaCompra,
  ajusteRedondeoNumero,
  alicuotaDefault,
  editarFacturaCompra,
  etiquetaAlicuotaIva,
  ivaDeCompra,
  tieneAplicacionesVigentes,
  TIPO_COMPROBANTE_COMPRA_LABEL,
  TIPOS_COMPROBANTE_COMPRA,
  type AlicuotaIvaCompra,
} from '../../lib/facturasCompra'
import { formatCurrency } from '../../lib/format'
import { friendlyError } from '../../lib/supabaseErrors'
import { Modal } from './Modal'
import { ConfirmDialog } from './ConfirmDialog'
import { Field, ErrorText, inputClass, selectClass } from './FormField'
import { SelectorAlicuotaIva } from './SelectorAlicuotaIva'
import { MONTO_INVALIDO, MontoInput } from './MontoInput'
import { useEnterComoTab } from '../../lib/useEnterComoTab'

type Props = {
  supabase: SupabaseClient
  factura: FacturaCompraSaldo
  onClose: () => void
  onSaved: () => void
}

// editar_factura_compra (docs/06_estructura_de_datos.md, RPC 10) — datos del comprobante, no ítems.
// Si el error está en los ítems, la corrección real es anular la factura y recargarla de nuevo —
// este formulario ni siquiera ofrece esos campos. Hoy solo lo habilita Virikyna Gestión (prop
// permitirEditarAnular de ProveedorCuentaCorriente y su propio detalle de factura).
// Tipo e IVA (docs/45): cambiar el tipo vuelve la alícuota al default del tipo nuevo, y el RPC
// recalcula IVA y total sobre el total sin IVA guardado. Con pagos o NC aplicados los dos quedan
// bloqueados (el RPC también lo rechaza): cambiarían lo que ya se imputó.
// Ajuste por redondeo (docs/71, D3): mismo bloqueo que el IVA; se suma al final, fuera del IVA.
// docs/79: el IVA va por ítem. Una factura mixta (ítems con IVA y exentos) arranca en "Mixto" y no
// cambia; elegir "IVA 21%" o "Exento" lo aplica a TODOS los ítems, con confirmación al guardar.
export function EditarFacturaCompraModal({ supabase, factura, onClose, onSaved }: Props) {
  const enterComoTab = useEnterComoTab()
  // Id propio del <form>: puede haber dos detalles de factura abiertos en la bandeja (docs/73).
  const idFormulario = useId()
  const [tipoComprobante, setTipoComprobante] = useState<TipoComprobanteCompra>(factura.tipo_comprobante)
  // null = mixta sin tocar (docs/79).
  const [ivaAlicuota, setIvaAlicuota] = useState<AlicuotaIvaCompra | null>(
    factura.iva_mixto ? null : aAlicuotaIvaCompra(factura.iva_alicuota),
  )
  const [confirmIvaATodos, setConfirmIvaATodos] = useState(false)
  const ajusteGuardado = ajusteRedondeoNumero(factura.ajuste_redondeo)
  const [ajuste, setAjuste] = useState(ajusteGuardado === 0 ? '' : String(ajusteGuardado))
  const bloqueado = tieneAplicacionesVigentes(factura)
  const totalSinIva = Number(factura.total_sin_iva)
  const ivaNuevo = ivaAlicuota === null ? Number(factura.iva) : ivaDeCompra(totalSinIva, ivaAlicuota)
  const totalNuevo = Math.round((totalSinIva + ivaNuevo + ajusteRedondeoNumero(ajuste)) * 100) / 100
  const cambiaTotal = Math.round(totalNuevo * 100) !== Math.round(Number(factura.total) * 100)
  const [numeroComprobante, setNumeroComprobante] = useState(factura.numero_comprobante ?? '')
  const [fechaComprobante, setFechaComprobante] = useState(factura.fecha_comprobante)
  const [formaPago, setFormaPago] = useState<FormaPagoCompra>(factura.forma_pago)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [confirmCerrar, setConfirmCerrar] = useState(false)

  function pedirCierre() {
    if (dirty) {
      setConfirmCerrar(true)
    } else {
      onClose()
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    // docs/79: aplanar una mixta se confirma (cambia el IVA de ítems que se cargaron distinto).
    if (factura.iva_mixto && ivaAlicuota !== null && !bloqueado) {
      setConfirmIvaATodos(true)
      return
    }
    await guardar()
  }

  async function guardar() {
    setConfirmIvaATodos(false)

    if (!fechaComprobante) {
      setError('La fecha del comprobante es obligatoria.')
      return
    }
    if (ajuste === MONTO_INVALIDO) {
      setError('Revisá el ajuste por redondeo: no es un monto válido.')
      return
    }
    if (totalNuevo < 0) {
      setError('El total no puede quedar negativo: el ajuste por redondeo es mayor que el total.')
      return
    }

    setSaving(true)
    const { error: rpcError } = await editarFacturaCompra(supabase, {
      facturaId: factura.id,
      tipoComprobante,
      numeroComprobante: numeroComprobante.trim() || null,
      fechaComprobante,
      formaPago,
      // docs/79: mixta sin tocar → la cabecera tal cual (el RPC no cambia nada).
      ivaAlicuota: ivaAlicuota ?? aAlicuotaIvaCompra(factura.iva_alicuota),
      ivaATodos: factura.iva_mixto && ivaAlicuota !== null,
      ajusteRedondeo: ajusteRedondeoNumero(ajuste),
    })
    setSaving(false)

    if (rpcError) {
      setError(friendlyError(rpcError))
      return
    }
    onSaved()
  }

  return (
    <Modal
      title="Editar factura de compra"
      onClose={pedirCierre}
      widthClassName="max-w-[480px]"
      cambiosSinGuardar={dirty}
      // Pie fijo: con el selector de IVA el formulario ya no entra en 720 px de alto y los botones
      // quedaban abajo del scroll.
      footer={
        <div className="flex flex-col gap-stack-sm">
          {error && <ErrorText>{error}</ErrorText>}
          <div className="flex justify-end gap-3">
            <button
              type="button"
              onClick={pedirCierre}
              className="rounded px-4 py-3 font-sans text-label-bold text-ink-soft hover:bg-bg"
            >
              Cancelar
            </button>
            <button
              type="submit"
              form={idFormulario}
              disabled={saving}
              className="rounded bg-accent px-4 py-3 font-sans text-label-bold text-white transition hover:bg-accent-dark disabled:opacity-60"
            >
              {saving ? 'Guardando...' : 'Guardar cambios'}
            </button>
          </div>
        </div>
      }
    >
      <form onKeyDown={enterComoTab}
        id={idFormulario}
        onSubmit={handleSubmit}
        onChangeCapture={() => setDirty(true)}
        className="flex flex-col gap-stack-md"
      >
        <p className="font-sans text-body-md text-ink-soft">
          Los ítems no se editan acá. Queda registrado en el Historial con el antes y el después.
        </p>

        <Field label="Tipo de comprobante">
          <select
            value={tipoComprobante}
            disabled={bloqueado}
            onChange={(e) => {
              const tipo = e.target.value as TipoComprobanteCompra
              setTipoComprobante(tipo)
              // docs/79: una mixta sigue mixta; el IVA se cambia a propósito con el selector.
              setIvaAlicuota((prev) => (prev === null ? null : alicuotaDefault(tipo)))
            }}
            className={`${selectClass} disabled:cursor-not-allowed disabled:opacity-60`}
          >
            {TIPOS_COMPROBANTE_COMPRA.map((t) => (
              <option key={t} value={t}>
                {TIPO_COMPROBANTE_COMPRA_LABEL[t]}
              </option>
            ))}
          </select>
        </Field>

        <div className="flex flex-col gap-2">
          <SelectorAlicuotaIva
            value={ivaAlicuota ?? 21}
            mixto={ivaAlicuota === null}
            onChange={setIvaAlicuota}
            disabled={bloqueado}
          />
          {factura.iva_mixto && ivaAlicuota !== null && !bloqueado && (
            <p className="font-sans text-label-md text-badge-amber-text">
              Esta factura tiene ítems con IVA y exentos: {etiquetaAlicuotaIva(ivaAlicuota)} se va a aplicar a todos.{' '}
              <button type="button" onClick={() => setIvaAlicuota(null)} className="underline">
                Dejarlo como estaba
              </button>
            </p>
          )}
          <Field label="Ajuste por redondeo" hint="Suma o resta al total final, fuera del IVA. Ej.: -0,02">
            <MontoInput
              value={ajuste}
              onChange={(v) => {
                setDirty(true)
                setAjuste(v)
              }}
              negativo
              disabled={bloqueado}
              aria-label="Ajuste por redondeo"
              className={`${inputClass} disabled:cursor-not-allowed disabled:opacity-60`}
            />
          </Field>
          {bloqueado ? (
            <p className="font-sans text-label-md text-ink-soft">
              Este comprobante ya tiene pagos o notas de crédito aplicados: el tipo, el IVA y el ajuste por
              redondeo no se pueden cambiar. Para corregirlos, revertí primero esos pagos desde el Historial.
            </p>
          ) : (
            <p className="font-sans text-label-md text-ink-soft" aria-live="polite">
              {ivaAlicuota === null ? 'IVA (mixto)' : etiquetaAlicuotaIva(ivaAlicuota)}: {formatCurrency(ivaNuevo)} · Total:{' '}
              <span className={cambiaTotal ? 'font-semibold text-ink' : ''}>{formatCurrency(totalNuevo)}</span>
              {cambiaTotal && <> (antes {formatCurrency(Number(factura.total))})</>}
            </p>
          )}
        </div>

        <Field label="Número de comprobante">
          <input
            data-autofocus
            value={numeroComprobante}
            onChange={(e) => setNumeroComprobante(e.target.value)}
            className={inputClass}
          />
        </Field>

        <Field label="Fecha del comprobante">
          <input
            type="date"
            value={fechaComprobante}
            onChange={(e) => setFechaComprobante(e.target.value)}
            className={inputClass}
          />
        </Field>

        {/* docs/57: acá es solo una etiqueta (no crea ni borra pagos). Con pagos aplicados queda fija;
            el RPC también lo rechaza. */}
        <Field
          label="Forma de pago"
          hint={
            bloqueado
              ? 'Tiene pagos aplicados: la forma de pago no se cambia.'
              : 'Cambiarla acá no registra ni borra pagos.'
          }
        >
          <select
            value={formaPago}
            disabled={bloqueado}
            onChange={(e) => setFormaPago(e.target.value as FormaPagoCompra)}
            className={`${selectClass} disabled:cursor-not-allowed disabled:opacity-60`}
          >
            <option value="contado">Contado</option>
            <option value="cuenta_corriente">Cuenta corriente</option>
          </select>
        </Field>

      </form>

      {confirmIvaATodos && ivaAlicuota !== null && (
        <ConfirmDialog
          title="Cambiar el IVA de todos los ítems"
          mensaje={`Esta factura tiene ítems con IVA y exentos. Al guardar, todos quedan en "${etiquetaAlicuotaIva(ivaAlicuota)}" y el total pasa a ${formatCurrency(totalNuevo)}. ¿Seguir?`}
          confirmLabel="Aplicar a todos y guardar"
          variant="primario"
          onCancel={() => setConfirmIvaATodos(false)}
          onConfirm={() => void guardar()}
        />
      )}

      {confirmCerrar && (
        <ConfirmDialog
          title="Cerrar sin guardar"
          mensaje="Hay cambios sin guardar en este formulario. ¿Querés cerrar de todos modos?"
          confirmLabel="Cerrar sin guardar"
          onCancel={() => setConfirmCerrar(false)}
          onConfirm={onClose}
        />
      )}
    </Modal>
  )
}
