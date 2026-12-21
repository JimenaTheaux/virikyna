import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  cargarProductosInventario,
  mapearFilaAnalisis,
  type FilaAnalisisPrecioDb,
  type Proveedor,
} from '@virikyna/shared'
import { supabase } from '../../../lib/supabaseClient'

const CLAVE = ['analisis', 'precios'] as const

// Una fila por producto activo, inventariable y con stock (docs/81). Los criterios los aplica la app.
export function useAnalisisPrecios() {
  return useQuery({
    queryKey: CLAVE,
    queryFn: async () => {
      const { data, error } = await supabase.rpc('analisis_precios_productos')
      if (error) throw error
      return ((data ?? []) as FilaAnalisisPrecioDb[]).map(mapearFilaAnalisis)
    },
  })
}

const PAGINA_ITEMS = 1000 // máximo de filas por consulta de la API

// Productos con ventas entre dos fechas (inclusive, hora argentina), con el mismo criterio que
// `ultima_venta` en analisis_precios_productos: sin anuladas ni internas. Solo se pide con un "hasta"
// anterior a hoy (`activo`); hasta hoy alcanza con la última venta.
export function useVendidosEntre(desde: string, hasta: string, activo: boolean) {
  return useQuery({
    queryKey: ['analisis', 'vendidos', desde, hasta],
    enabled: activo,
    placeholderData: keepPreviousData,
    queryFn: async () => {
      const pagina = (n: number) =>
        supabase
          .from('venta_items')
          .select('producto_id, venta:ventas!inner(id)', { count: n === 0 ? 'exact' : undefined })
          .gte('venta.created_at', `${desde}T00:00:00-03:00`)
          .lte('venta.created_at', `${hasta}T23:59:59.999999-03:00`)
          .neq('venta.estado', 'anulada')
          .is('venta.estado_interno', null)
          .order('id')
          .range(n * PAGINA_ITEMS, (n + 1) * PAGINA_ITEMS - 1)
      const primera = await pagina(0)
      if (primera.error) throw primera.error
      const paginas = Math.ceil((primera.count ?? 0) / PAGINA_ITEMS)
      const resto = await Promise.all(Array.from({ length: Math.max(0, paginas - 1) }, (_, i) => pagina(i + 1)))
      const ids = new Set<string>()
      for (const r of [primera, ...resto]) {
        if (r.error) throw r.error
        for (const it of r.data ?? []) if (it.producto_id) ids.add(it.producto_id)
      }
      return ids
    },
  })
}

// Productos completos y proveedores: los necesitan la ficha del artículo y "Actualizar precios"
// (los mismos que usa Inventario).
export function useProductosYProveedores() {
  return useQuery({
    queryKey: ['analisis', 'productos-completos'],
    queryFn: async () => {
      const [productos, proveedores] = await Promise.all([
        cargarProductosInventario(supabase),
        supabase.from('proveedores').select('*').order('razon_social'),
      ])
      if (productos.error) throw productos.error
      if (proveedores.error) throw proveedores.error
      return { productos: productos.data, proveedores: (proveedores.data ?? []) as Proveedor[] }
    },
    staleTime: 0,
  })
}

// "Revisado, dejar el precio" por `dias`, o quitarlo (dias null).
export function useMarcarRevisado() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({ ids, dias }: { ids: string[]; dias: number | null }) => {
      const { data, error } = await supabase.rpc('marcar_precio_revisado', { p_producto_ids: ids, p_dias: dias })
      if (error) throw error
      return Number(data ?? 0)
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: CLAVE }),
  })
}

export function useRecargarAnalisis() {
  const queryClient = useQueryClient()
  return () => queryClient.invalidateQueries({ queryKey: ['analisis'] })
}
