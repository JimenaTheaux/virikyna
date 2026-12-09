import {
  ALICUOTAS_IVA_COMPRA,
  aAlicuotaIvaCompra,
  etiquetaCortaAlicuotaIva,
  type AlicuotaIvaCompra,
} from '../../lib/totalesCompra'
import { ControlSegmentado } from './ControlSegmentado'

const OPCIONES = ALICUOTAS_IVA_COMPRA.map((a) => ({ value: String(a), label: etiquetaCortaAlicuotaIva(a) }))

type Props = {
  value: AlicuotaIvaCompra
  onChange: (alicuota: AlicuotaIvaCompra) => void
  size?: 'compact' | 'touch'
  disabled?: boolean
  // docs/79: las filas tienen IVA distinto. No se marca ninguna opción; elegir una la aplica a todas.
  mixto?: boolean
}

// IVA del comprobante de compra (docs/45): "IVA 21%" / "Exento". Mismo control en la carga (Local,
// Gestión e Inventario) y en la edición. El default por tipo lo pone cada formulario con
// alicuotaDefault al cambiar el tipo. docs/79: el IVA va por fila; esto lo aplica a TODAS.
export function SelectorAlicuotaIva({ value, onChange, size, disabled, mixto = false }: Props) {
  return (
    <div className="flex flex-col">
      <ControlSegmentado
        legend={mixto ? 'IVA del comprobante: mixto' : 'IVA del comprobante'}
        opciones={OPCIONES}
        value={mixto ? '' : String(value)}
        onChange={(v) => onChange(aAlicuotaIvaCompra(v))}
        size={size}
        disabled={disabled}
      />
      {mixto && (
        <p className="mt-1 font-sans text-label-md text-ink-soft">Cada fila tiene el suyo; elegir uno lo aplica a todas.</p>
      )}
    </div>
  )
}
