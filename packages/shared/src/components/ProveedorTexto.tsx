// Proveedor de un producto en un listado (docs/81) — un solo formato para las tres apps.
// Violeta oscuro en negrita (badge-violet-text #5E3F75: ~9:1 sobre blanco y sobre la fila alternada,
// AA y AAA) para distinguirlo de la marca (gris) y de los precios (turquesa). Sin proveedor no se
// muestra nada (decisión de la dueña, 2026-12-16).
//
// El color no es la única pista: en las tablas va en su propia columna con encabezado; en las listas
// compactas (`etiqueta`) el lector de pantalla oye "proveedor" y se ve el prefijo "Prov." si se pide.
type Props = {
  nombre: string | null | undefined
  // Listas compactas (segunda línea del producto): anuncia "proveedor" al lector de pantalla.
  etiqueta?: boolean
  // Muestra "Prov." delante (cuando no hay columna con encabezado que lo diga).
  prefijo?: boolean
  className?: string
}

export const CLASE_PROVEEDOR = 'font-semibold text-badge-violet-text'

export function ProveedorTexto({ nombre, etiqueta = false, prefijo = false, className = '' }: Props) {
  const texto = nombre?.trim()
  if (!texto) return null
  return (
    <span className={`${CLASE_PROVEEDOR} ${className}`} title={texto}>
      {prefijo ? (
        <span className="font-normal" aria-hidden="true">
          Prov.{' '}
        </span>
      ) : null}
      {etiqueta || prefijo ? <span className="sr-only">Proveedor: </span> : null}
      {texto}
    </span>
  )
}
