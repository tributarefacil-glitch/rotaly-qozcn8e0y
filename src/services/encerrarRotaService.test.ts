import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  buildRotaEncerramentoPlan,
  buildEncerrarRotaOrderCancelPayload,
} from './encerrarRotaService'
import { deliveryService } from './deliveryService'

const MOTIVO = 'Entregador acidentado — rota interrompida'

function makeOrders() {
  return [
    { id: 'ord_del_1', status: 'delivered' },
    { id: 'ord_del_2', status: 'delivered' },
    { id: 'ord_pend_1', status: 'assigned' },
    { id: 'ord_pend_2', status: 'pending' },
    { id: 'ord_transit_1', status: 'in_transit' },
    { id: 'ord_cancel_1', status: 'cancelled' },
  ] as any[]
}

describe('encerrarRotaService - buildRotaEncerramentoPlan (puro)', () => {
  it('preserva concluídas e já canceladas; cancela toda pendente/em trânsito com o mesmo motivo', () => {
    const plan = buildRotaEncerramentoPlan({
      courierId: 'courier_1',
      motivo: MOTIVO,
      orders: makeOrders(),
    })

    expect(plan.cancelOrderIds.sort()).toEqual(['ord_pend_1', 'ord_pend_2', 'ord_transit_1'].sort())
    expect(plan.preservedDeliveredIds).toEqual(['ord_del_1', 'ord_del_2'])
    expect(plan.preservedCancelledIds).toEqual(['ord_cancel_1'])
    expect(plan.cancelReasonApplied).toBe(MOTIVO)
    expect(plan.courierNextStatus).toBe('idle')
  })

  it('normaliza motivo com espaços nas bordas', () => {
    const plan = buildRotaEncerramentoPlan({
      courierId: 'courier_1',
      motivo: `  ${MOTIVO}  `,
      orders: makeOrders(),
    })
    expect(plan.motivo).toBe(MOTIVO)
    expect(plan.cancelReasonApplied).toBe(MOTIVO)
  })

  it('lote vazio: nada a cancelar, nada preservado', () => {
    const plan = buildRotaEncerramentoPlan({ courierId: 'c1', motivo: MOTIVO, orders: [] })
    expect(plan.cancelOrderIds).toEqual([])
    expect(plan.preservedDeliveredIds).toEqual([])
    expect(plan.preservedCancelledIds).toEqual([])
  })

  it('payload único de cancelamento: status cancelled + notes motivo + route_finished', () => {
    const nowIso = '2026-12-29T14:00:00.000Z'
    const payload = buildEncerrarRotaOrderCancelPayload(MOTIVO, nowIso)
    expect(payload).toEqual({
      status: 'cancelled',
      notes: MOTIVO,
      route_finished: true,
      route_finished_at: nowIso,
    })
    // Mesmo motivo para todas as pendentes do lote
    expect(buildEncerrarRotaOrderCancelPayload(MOTIVO, nowIso).notes).toBe(
      buildEncerrarRotaOrderCancelPayload(MOTIVO, '2026-12-29T14:00:01.000Z').notes,
    )
  })
})

describe('deliveryService.encerrarRotaPorAdmin - integração (spy direto no pb, sem vi.mock do módulo)', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('cancela todas as pendentes com o mesmo motivo, preserva delivered/cancelled e leva o entregador a idle', async () => {
    const pbModule = await import('@/lib/pocketbase/client')
    const pb = pbModule.default

    const courierOrders = [
      { id: 'ord_del_1', status: 'delivered', tracking_code: 'TRK-1', route_batch_key: 'batch_a' },
      { id: 'ord_pend_1', status: 'assigned', tracking_code: 'TRK-2', route_batch_key: 'batch_a' },
      { id: 'ord_transit_1', status: 'in_transit', tracking_code: 'TRK-3', route_batch_key: '' },
      { id: 'ord_cancel_1', status: 'cancelled', tracking_code: 'TRK-4', route_batch_key: '' },
    ]

    const getFullListSpy = vi
      .spyOn(pb.collection('orders'), 'getFullList')
      .mockResolvedValue(courierOrders as any)
    const updateOrderSpy = vi.spyOn(pb.collection('orders'), 'update').mockResolvedValue({} as any)
    const updateUserSpy = vi.spyOn(pb.collection('users'), 'update').mockResolvedValue({} as any)
    const createAuditSpy = vi
      .spyOn(pb.collection('audit_trail'), 'create')
      .mockResolvedValue({} as any)
    const notifySpy = vi.spyOn(deliveryService, 'createNotification').mockResolvedValue({} as any)

    const res = await deliveryService.encerrarRotaPorAdmin({
      courierId: 'courier_9',
      motivo: MOTIVO,
    })

    // Concluídas intactas: nenhuma atualização em delivered/cancelled
    const updatedIds = updateOrderSpy.mock.calls.map((c) => c[0])
    expect(updatedIds.sort()).toEqual(['ord_pend_1', 'ord_transit_1'].sort())

    // Mesmo motivo em TODAS as pendentes canceladas
    for (const call of updateOrderSpy.mock.calls as unknown as [string, any][]) {
      expect(call[1]).toMatchObject({
        status: 'cancelled',
        notes: MOTIVO,
        route_finished: true,
      })
      expect(typeof call[1].route_finished_at).toBe('string')
    }

    // Entregador idle
    expect(updateUserSpy).toHaveBeenCalledWith('courier_9', { status: 'idle' })

    // Auditoria: ação humana do admin
    expect(createAuditSpy.mock.calls.length).toBeGreaterThanOrEqual(1)
    for (const auditCall of createAuditSpy.mock.calls as unknown as any[][]) {
      const auditPayload = auditCall[0] as any
      const metadata = auditPayload.metadata
      expect(metadata.system_trigger).toBe(false)
      expect(typeof metadata.actor_name).toBe('string')
      expect(auditPayload.action).toBe('encerrar_rota_admin')
      expect(metadata.motivo).toBe(MOTIVO)
    }

    expect(res.success).toBe(true)
    expect(res.cancelledOrdersCount).toBe(2)
    expect(res.preservedDeliveredCount).toBe(1)
    expect(res.preservedCancelledCount).toBe(1)
    expect(res.courierNextStatus).toBe('idle')
    expect(notifySpy).toHaveBeenCalledTimes(1)

    // Filtro pega TODOS os pedidos do entregador (o plano decide o que preservar)
    expect(String((getFullListSpy.mock.calls[0] as any)?.[0]?.filter)).toContain(
      "courier_id='courier_9'",
    )

    getFullListSpy.mockRestore()
    updateOrderSpy.mockRestore()
    updateUserSpy.mockRestore()
    createAuditSpy.mockRestore()
    notifySpy.mockRestore()
  })

  it('não encerra sem motivo informado', async () => {
    await expect(
      deliveryService.encerrarRotaPorAdmin({ courierId: 'courier_9', motivo: '   ' }),
    ).rejects.toThrow(/motivo é obrigatório/i)
  })
})
