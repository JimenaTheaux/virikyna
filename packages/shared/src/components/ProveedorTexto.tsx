// Proveedor de un producto en un listado (docs/81) — un solo formato para las tres apps.
// Se distingue de la marca (gris) y de los precios (turquesa) por COLOR y por TAMAÑO: violeta claro,
// 11 px en negrita, renglón de 14 px (así la segunda línea no agranda las filas). Pedido de la dueña
// (2026-12-16): más chico y un violeta "tipo pastel". #8A63A8 es el violeta más claro que sigue
// pasando AA para texto (4,7:1 sobre blanco, 4,6:1 sobre la fila alternada); un pastel de verdad
// (~#B79CD0) queda en 2,4:1 y no se lee. Sin proveedor no se muestra nada.
// El tamaño va en la clase: no ponerle text-label-md ni otro tamaño al lado (pisaría este).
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

export const CLASE_PROVEEDOR = 'font-sans text-[11px] font-semibold leading-[14px] text-[#8A63A8]'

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
