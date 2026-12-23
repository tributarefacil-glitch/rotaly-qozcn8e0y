import type { OrderRecord } from '@/types/delivery'

/**
 * Encerramento de rota pelo admin na Torre de Controle (caso de emergência:
 * entregador incapacitado com rota aberta).
 *
 * Regras do dono:
 * - Cancela TODAS as entregas pendentes/em trânsito do lote ativo de uma vez,
 *   sempre com o MESMO motivo informado pelo admin.
 * - NUNCA cancela entregas já concluídas (delivered) nem canceladas.
 * - O entregador sai de 'busy' e volta para 'idle'.
 * - Auditoria com actor_name = nome do admin autenticado e
 *   metadata.system_trigger = false (ação humana, não automática).
 */

export const ROUTE_CLOSED_STATUS = 'cancelled' as const

export interface RotaEncerramentoPlan {
  courierId: string
  motivo: string
  /** ids das entregas que serão canceladas (pending/in_transit/assigned/ocorrências) */
  cancelOrderIds: string[]
  /** motivo único aplicado a todas as entregas canceladas */
  cancelReasonApplied: string
  /** ids das entregas concluídas que NÃO serão tocadas */
  preservedDeliveredIds: string[]
  /** ids já cancelados anteriormente — preservados também */
  preservedCancelledIds: string[]
  /** status final do entregador após encerrar a rota */
  courierNextStatus: 'idle'
}

export interface EncerrarRotaOrderCancelPayload {
  status: typeof ROUTE_CLOSED_STATUS
  notes: string
  route_finished: true
  route_finished_at: string
}

/**
 * Função pura: decide o que será cancelado e o que fica intacto.
 * Não toca no banco — usada pelo service e testada isoladamente.
 */
export function buildRotaEncerramentoPlan(params: {
  courierId: string
  motivo: string
  orders: Pick<OrderRecord, 'id' | 'status'>[]
}): RotaEncerramentoPlan {
  const { courierId, motivo, orders } = params
  const trimmedMotivo = (motivo || '').trim()

  const cancelOrderIds: string[] = []
  const preservedDeliveredIds: string[] = []
  const preservedCancelledIds: string[] = []

  for (const order of orders) {
    if (order.status === 'delivered') {
      preservedDeliveredIds.push(order.id)
      continue
    }
    if (order.status === 'cancelled') {
      preservedCancelledIds.push(order.id)
      continue
    }
    cancelOrderIds.push(order.id)
  }

  return {
    courierId,
    motivo: trimmedMotivo,
    cancelOrderIds,
    cancelReasonApplied: trimmedMotivo,
    preservedDeliveredIds,
    preservedCancelledIds,
    courierNextStatus: 'idle',
  }
}

/** Payload único de cancelamento — mesmo motivo em todas as pendentes do lote. */
export function buildEncerrarRotaOrderCancelPayload(
  motivo: string,
  nowIso: string,
): EncerrarRotaOrderCancelPayload {
  return {
    status: ROUTE_CLOSED_STATUS,
    notes: motivo,
    route_finished: true,
    route_finished_at: nowIso,
  }
}
