import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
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
