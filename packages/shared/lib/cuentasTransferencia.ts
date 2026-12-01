// docs/77 — Cuentas por las que puede salir (pago, egreso) o entrar (cobro) una transferencia desde
// Caja Gestión: todas menos Efectivo (hoy Mercado Pago y Galicia). La base lo vuelve a validar
// (cuenta_de_transferencia). Solo Gestión: en Local la transferencia va a la cuenta de siempre.
import { useQuery } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'

export type CuentaTransferencia = { id: string; nombre: string }

export const CUENTAS_TRANSFERENCIA_KEY = ['cuentas-transferencia'] as const

export function useCuentasTransferencia(supabase: SupabaseClient, habilitado = true) {
  return useQuery({
    queryKey: CUENTAS_TRANSFERENCIA_KEY,
    enabled: habilitado,
    staleTime: 10 * 60 * 1000, // las cuentas casi no cambian
    queryFn: async (): Promise<CuentaTransferencia[]> => {
      const { data, error } = await supabase.from('cuentas').select('id, nombre').neq('nombre', 'Efectivo').order('nombre', { ascending: false })
      if (error) throw error
      return (data ?? []) as CuentaTransferencia[]
    },
  })
}

export function nombreCuenta(cuentas: CuentaTransferencia[] | undefined, id: string | null | undefined): string | null {
  if (!id) return null
  return cuentas?.find((c) => c.id === id)?.nombre ?? null
}
