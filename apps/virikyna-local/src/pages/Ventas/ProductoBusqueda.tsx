import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type KeyboardEvent, type Ref, type RefObject } from 'react'
import type { Producto } from '@virikyna/shared'
import { supabase } from '../../lib/supabaseClient'
import { armarFiltroBusquedaProducto, ProductoLinea, useDebouncedValue } from '@virikyna/shared'

export type ProductoVenta = Pick<
  Producto,
  'id' | 'nombre' | 'marca' | 'descripcion' | 'codigo_barras' | 'codigo_interno' | 'precio_venta'
>

// Lo que el padre puede hacer con el buscador además de enfocarlo: Ventas le pasa las teclas que
// llegan con el foco fuera de los campos (docs/04, módulo 3, "regla del buscador").
export type ProductoBusquedaControl = {
  escribir: (texto: string) => void
}

// Cuántas coincidencias trae una búsqueda por palabras. La lista scrollea: con 8 se cortaba antes de
// mostrar todas las de una palabra común.
const MAX_RESULTADOS = 50
// Aire entre el fondo de la lista y el borde de la ventana (el pie fijo de deciDATA ocupa 32px).
const MARGEN_INFERIOR = 56
// Alto mínimo de la lista aunque la ventana sea muy baja (unos 2 renglones y medio).
const ALTO_MINIMO_LISTA = 160

const SELECT_PRODUCTO_VENTA = 'id, nombre, marca, descripcion, codigo_barras, codigo_interno, precio_venta'

// Valor entre comillas para un filtro .or() de PostgREST: los códigos pueden traer , . : ( ).
function valorFiltro(v: string) {
  return `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

// Producto activo cuyo código de barras o código interno es exactamente `codigo`. Acepta el código
// tipeado en otra caja (int-00042 → INT-00042), pero si eso da más de uno no elige.
async function buscarPorCodigoExacto(codigo: string): Promise<ProductoVenta | null> {
  const variantes = [...new Set([codigo, codigo.toUpperCase(), codigo.toLowerCase()])].map(valorFiltro).join(',')
  const { data } = await supabase
    .from('productos')
    .select(SELECT_PRODUCTO_VENTA)
    .eq('estado', 'activo')
    .eq('no_inventariable', false) // docs/80: SERVICIO DE ENVIO no se vende
    .or(`codigo_barras.in.(${variantes}),codigo_interno.in.(${variantes})`)
    .limit(3)
  const filas = (data ?? []) as ProductoVenta[]
  const exacto = filas.filter((p) => p.codigo_barras === codigo || p.codigo_interno === codigo)
  if (exacto.length === 1) return exacto[0]
  if (exacto.length === 0 && filas.length === 1) return filas[0]
  return null
}

type Props = {
  inputRef?: RefObject<HTMLInputElement>
  controlRef?: Ref<ProductoBusquedaControl>
  onElegir: (p: ProductoVenta) => void
  // 'ventas': el buscador grande de la pantalla de Ventas (body-lg). 'compacto': el del cambio en
  // Devolución / Cambio. Los dos toman el foco al montarse.
  variante?: 'ventas' | 'compacto'
}

// Buscador de productos para vender — Ventas y el cambio de una devolución usan este mismo
// componente (misma consulta, mismo renglón de resultado). Recibe tanto texto tipeado como lectura
// de código de barras (el lector envía el código y termina con Enter, igual que un tipeo rápido).
//
// Enter con texto (docs/04, módulo 3):
// - Si se eligió un resultado con ↑ ↓, agrega ese.
// - Si no, busca el código EXACTO en la base, sin esperar el debounce: si existe, lo agrega. Si no,
//   muestra la lista y no agrega nada — nunca el primer resultado parcial (un código que es parte
//   de otro traería el producto equivocado).
// Mientras se resuelve, el texto queda seleccionado: si el lector manda otro código, lo reemplaza.
export function ProductoBusqueda({ inputRef, controlRef, onElegir, variante = 'ventas' }: Props) {
  const ventas = variante === 'ventas'
  const propioRef = useRef<HTMLInputElement>(null)
  const ref = inputRef ?? propioRef
  const [texto, setTexto] = useState('')
  const [resultados, setResultados] = useState<ProductoVenta[]>([])
  // -1 = ninguno elegido: Enter solo agrega lo que se eligió con las flechas o un código exacto.
  const [highlighted, setHighlighted] = useState(-1)
  const [buscando, setBuscando] = useState(false)
  const textoDebounced = useDebouncedValue(texto, 200)
  // Texto actual para las búsquedas que terminan después de que el usuario siguió escribiendo.
  const textoRef = useRef(texto)
  textoRef.current = texto
  // Solo la última búsqueda parcial pisa los resultados.
  const pedidoRef = useRef(0)
  // Texto de búsqueda cuyos resultados están en pantalla.
  const mostradaRef = useRef('')
  // Lista de resultados: alto máximo = lo que queda de ventana debajo del buscador, con scroll.
  const listaRef = useRef<HTMLDivElement>(null)
  const [altoLista, setAltoLista] = useState<number | null>(null)
  const abierta = texto.trim() !== ''

  useLayoutEffect(() => {
    if (!abierta) return
    function medir() {
      const input = ref.current
      if (!input) return
      const libre = window.innerHeight - input.getBoundingClientRect().bottom - MARGEN_INFERIOR
      setAltoLista(Math.max(ALTO_MINIMO_LISTA, Math.floor(libre)))
    }
    medir()
    window.addEventListener('resize', medir)
    return () => window.removeEventListener('resize', medir)
  }, [abierta, ref])

  // Con ↑ ↓ el resultado elegido queda siempre a la vista dentro de la lista.
  useEffect(() => {
    if (highlighted < 0) return
    const fila = listaRef.current?.querySelector<HTMLElement>(`[data-resultado="${highlighted}"]`)
    fila?.scrollIntoView({ block: 'nearest' })
  }, [highlighted])


  useImperativeHandle(controlRef, () => ({
    escribir(t: string) {
      setTexto((prev) => prev + t)
      ref.current?.focus()
    },
  }))

  // "Buscando..." aparece apenas se tipea (sin esperar el debounce) para que el buscador no se
  // quede mostrando resultados obsoletos mientras el usuario sigue escribiendo.
  // Si el texto vuelve a ser el de los resultados que ya se ven (tipear y borrar rápido, sin que
  // cambie el debounce), no hay búsqueda nueva en camino: no se muestra "Buscando...".
  useEffect(() => {
    setHighlighted(-1)
    const q = texto.trim()
    setBuscando(q !== '' && q !== mostradaRef.current)
  }, [texto])

  function buscarParcial(q: string) {
    const pedido = ++pedidoRef.current
    supabase
      .from('productos')
      .select(SELECT_PRODUCTO_VENTA)
      .eq('estado', 'activo')
      .eq('no_inventariable', false) // docs/80
      .or(armarFiltroBusquedaProducto(q))
      .order('nombre')
      .limit(MAX_RESULTADOS)
      .then(({ data }) => {
        if (pedido !== pedidoRef.current) return
        mostradaRef.current = q
        setResultados((data ?? []) as ProductoVenta[])
        setHighlighted(-1)
        setBuscando(false)
      })
  }

  useEffect(() => {
    const q = textoDebounced.trim()
    if (!q) {
      pedidoRef.current++
      mostradaRef.current = ''
      setResultados([])
      setBuscando(false)
      return
    }
    buscarParcial(q)
  }, [textoDebounced])

  // `resuelto`: el texto con el que se encontró el producto. Si mientras tanto se escribió otra cosa
  // (el lector ya mandó el código siguiente), se agrega igual pero no se borra lo nuevo.
  function elegir(p: ProductoVenta, resuelto?: string) {
    onElegir(p)
    if (resuelto === undefined || textoRef.current.trim() === resuelto) {
      pedidoRef.current++
      mostradaRef.current = ''
      setTexto('')
      setResultados([])
    }
    ref.current?.focus()
  }

  async function resolverEnter(q: string) {
    const exacto = await buscarPorCodigoExacto(q)
    if (exacto) {
      elegir(exacto, q)
      return
    }
    // Sin código exacto: la lista, ya (sin esperar el debounce). El cursor vuelve al final para
    // seguir escribiendo.
    if (textoRef.current.trim() !== q) return
    const input = ref.current
    if (input) input.setSelectionRange(input.value.length, input.value.length)
    buscarParcial(q)
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'ArrowDown') {
      if (resultados.length) {
        e.preventDefault()
        setHighlighted((h) => (h + 1) % resultados.length)
      }
    } else if (e.key === 'ArrowUp') {
      if (resultados.length) {
        e.preventDefault()
        setHighlighted((h) => (h <= 0 ? resultados.length - 1 : h - 1))
      }
    } else if (e.key === 'Enter') {
      // Con texto en el buscador, Enter nunca llega al atajo global de "Cobrar". Solo con el
      // buscador vacío burbujea: ahí Enter sí cobra (Ventas).
      const q = texto.trim()
      if (!q) return
      e.preventDefault()
      e.stopPropagation()
      const elegido = highlighted >= 0 ? resultados[highlighted] : undefined
      if (elegido) {
        elegir(elegido)
        return
      }
      e.currentTarget.select()
      void resolverEnter(q)
    } else if (e.key === 'Escape') {
      // Con texto cargado, Escape solo limpia el buscador. Vacío, burbujea: en Ventas saca el foco
      // del buscador (atajos con letras activos); en Devolución / Cambio cierra el modal.
      if (texto.trim()) {
        e.preventDefault()
        e.stopPropagation()
        pedidoRef.current++
        mostradaRef.current = ''
        setTexto('')
        setResultados([])
      }
    }
  }

  return (
    <div className="relative">
      <input
        ref={ref}
        autoFocus
        value={texto}
        onChange={(e) => setTexto(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder="Buscar por nombre, marca o código de barras..."
        aria-label="Buscar producto"
        className={
          ventas
            ? 'w-full rounded-lg border-2 border-line bg-surface px-4 py-2.5 font-sans text-body-lg text-ink outline-none focus:border-accent'
            : 'w-full rounded border border-line bg-surface px-4 py-2.5 font-sans text-body-md text-ink outline-none focus:border-accent'
        }
      />
      {abierta && (
        <div
          className="absolute z-20 mt-1 flex w-full flex-col overflow-hidden rounded-lg border border-line bg-surface shadow-lg"
          style={altoLista ? { maxHeight: altoLista } : undefined}
        >
          {buscando && <p className="px-4 py-3 font-sans text-body-md text-ink-soft">Buscando...</p>}
          {!buscando && resultados.length === 0 && (
            <p className="px-4 py-3 font-sans text-body-md text-ink-soft">Sin resultados.</p>
          )}
          <div ref={listaRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {resultados.map((p, i) => (
            <button
              key={p.id}
              type="button"
              data-resultado={i}
              // Sin foco al clic: el foco sigue en el buscador (Enter y el lector siguen andando).
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => elegir(p)}
              className={[
                'block w-full border-b border-line/60 px-4 py-2 text-left last:border-0',
                i === highlighted ? 'bg-accent-light' : 'hover:bg-bg',
              ].join(' ')}
            >
              <ProductoLinea producto={p} precio={p.precio_venta} tamano={ventas ? 'lg' : 'md'} />
            </button>
          ))}
          </div>
          {!buscando && resultados.length > 0 && (
            <p className="flex-shrink-0 border-t border-line bg-bg px-4 py-1.5 font-sans text-label-md text-ink-soft">
              {resultados.length === MAX_RESULTADOS
                ? `Primeros ${MAX_RESULTADOS} resultados: escribí más para afinar. `
                : `${resultados.length} ${resultados.length === 1 ? 'resultado' : 'resultados'}. `}
              Elegí con ↑ ↓ y Enter, o con un clic. Enter solo agrega directo un código exacto.
            </p>
          )}
        </div>
      )}
    </div>
  )
}
