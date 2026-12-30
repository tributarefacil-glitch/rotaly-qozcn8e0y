import { describe, it, expect } from 'vitest'
import {
  calculateCanonicalCourierTotals,
  getCanonicalCourierBalance,
} from '@/services/canonicalCourierTotalsService'
import { fuelAccountService } from '@/services/fuelAccountService'
import {
  getOperationalMonthStart,
  getOperationalPreviousMonthRange,
} from '@/lib/operationalWindow'
import type {
  FuelAdvanceRecord,
  OrderRecord,
  RouteBatchTelemetryRecord,
  UserRecord,
} from '@/types/delivery'

/**
 * REGRA IMUTÁVEL DO DONO (fechamento de mês):
 * "sempre que encerrar o mes, o saldo em dinheiro e levado para o mes seguinte.
 *  o km inicia zerado no mes, somente o saldo em dinheiro que vai para o mes seguinte."
 *
 * Estes testes de regressão fixam:
 * 1. Carry-over: somente o SALDO EM DINHEIRO carrega para o mês seguinte.
 * 2. Km, combustível e adiantamento iniciam ZERADOS a cada mês (janela operacional
 *    America/Sao_Paulo, 05h-23h59 de Brasília).
 * 3. Janela "Este Mês" idêntica em todo o sistema (getOperationalMonthStart).
 * 4. Bugs 0.0.647/0.0.648: km 1x por lote (dedup route_batch_key) e card KM Pagamento
 *    consumindo os campos canônicos (km_pagamento/combustivel_pagamento).
 */

const COURIER_ID = 'test_courier_month_close'

function makeCourier(overrides: Partial<UserRecord> = {}): UserRecord {
  return {
    id: COURIER_ID,
    name: 'Entregador Teste',
    vehicle_type: 'moto',
    status: 'active',
    opening_balance: 0,
    ...overrides,
  } as unknown as UserRecord
}

function isoAt(ts: number): string {
  return new Date(ts).toISOString()
}

function makeBatch(
  routeBatchKey: string,
  km: number,
  finishedTs: number,
): RouteBatchTelemetryRecord {
  return {
    id: `tb_${routeBatchKey}`,
    collectionId: 'route_batch_telemetry',
    collectionName: 'route_batch_telemetry',
    route_batch_key: routeBatchKey,
    courier_id: COURIER_ID,
    km_gps_total: km,
    km_viario_total: km,
    km_oficial: km,
    route_started_at: isoAt(finishedTs - 3600000),
    route_finished_at: isoAt(finishedTs),
    created: isoAt(finishedTs - 3600000),
    updated: isoAt(finishedTs),
    status: 'processed',
    deviation_classification: [],
    pings_count: 10,
  } as unknown as RouteBatchTelemetryRecord
}

function makeOrder(id: string, batchKey: string, finishedTs: number): OrderRecord {
  return {
    id,
    courier_id: COURIER_ID,
    status: 'delivered',
    created: isoAt(finishedTs - 3600000),
    updated: isoAt(finishedTs),
    route_finished_at: isoAt(finishedTs),
    actual_arrival: isoAt(finishedTs),
    route_batch_key: batchKey,
    distance_km: 10,
    total_route_with_return_km: 30,
    km_real_rodado: 30,
  } as unknown as OrderRecord
}

function makeAdvance(id: string, amount: number, dateTs: number): FuelAdvanceRecord {
  return {
    id,
    courier_id: COURIER_ID,
    amount,
    date: isoAt(dateTs),
    status: 'active',
    entry_type: 'advance',
    created: isoAt(dateTs),
    updated: isoAt(dateTs),
  } as unknown as FuelAdvanceRecord
}

// Janela operacional real (America/Sao_Paulo): início do mês corrente e do mês anterior
const now = new Date()
const monthStart = getOperationalMonthStart(now)
const prevRange = getOperationalPreviousMonthRange(now)
// Dia 2 do mês corrente (dentro de "Este Mês") e dia 2 do mês anterior
const currentMonthTs = monthStart.timestamp + 24 * 3600000
const previousMonthTs = prevRange.start + 24 * 3600000

describe('Regra IMUTÁVEL de fechamento de mês (só saldo em dinheiro carrega)', () => {
  it('saldo em dinheiro carrega (carry-over via opening_balance + cutoff) e km/combustível/adiantamento do mês anterior zeram', () => {
    // Entregador com fechamento de mês oficial: saldo em dinheiro de R$ 82,03
    // embutido no opening_balance e cutoff_date no início do mês operacional corrente.
    const courier = makeCourier({
      opening_balance: 82.03,
      cutoff_date: isoAt(monthStart.timestamp),
    })

    const result = calculateCanonicalCourierTotals({
      courier,
      periodFilter: 'month',
      telemetryBatches: [
        makeBatch('prev_batch', 30, previousMonthTs),
        makeBatch('cur_batch', 15, currentMonthTs),
      ],
      orders: [
        makeOrder('o_prev', 'prev_batch', previousMonthTs),
        makeOrder('o_cur', 'cur_batch', currentMonthTs),
      ],
      advances: [makeAdvance('adv_prev', 100, previousMonthTs)],
      settings: null,
    })

    // Km do mês anterior NÃO carrega: no mês corrente só o km do mês conta
    expect(result.totalOfficialKm).toBeCloseTo(15, 1)
    // Combustível do mês anterior NÃO carrega: gasto do mês = só o lote do mês
    expect(result.totalSpent).toBeCloseTo(Number(((15 / 30) * 6.49).toFixed(2)), 1)
    // Adiantamento do mês anterior NÃO carrega nos cards do mês
    expect(result.totalAdvances).toBe(0)
    expect(result.periodAdvances).toBe(0)
    expect(result.advanceCount).toBe(0)

    // O SALDO EM DINHEIRO carrega: opening_balance (carry-over) + adiantamentos
    // pós-corte (nenhum) - gasto pós-corte (só o lote do mês corrente)
    expect(result.postCutoffAdvances).toBe(0)
    expect(result.postCutoffSpent).toBeCloseTo(Number(((15 / 30) * 6.49).toFixed(2)), 1)
    expect(result.balance).toBeCloseTo(82.03 - (15 / 30) * 6.49, 1)
  })

  it('sem cutoff rebaseado, o saldo implícito soma todo o dinheiro e todo o gasto, mas os totais do mês continuam só do mês corrente', () => {
    const courier = makeCourier({ opening_balance: 0 })

    const result = calculateCanonicalCourierTotals({
      courier,
      periodFilter: 'month',
      telemetryBatches: [
        makeBatch('prev_batch', 30, previousMonthTs),
        makeBatch('cur_batch', 15, currentMonthTs),
      ],
      orders: [
        makeOrder('o_prev', 'prev_batch', previousMonthTs),
        makeOrder('o_cur', 'cur_batch', currentMonthTs),
      ],
      advances: [makeAdvance('adv_prev', 100, previousMonthTs)],
      settings: null,
    })

    // Totais do mês: apenas o lote do mês corrente
    expect(result.totalOfficialKm).toBeCloseTo(15, 1)
    expect(result.totalAdvances).toBe(0)
    expect(result.advanceCount).toBe(0)

    // Saldo (dinheiro) leva em conta o histórico pós-corte completo:
    // 100 de adiantamento anterior - combustível dos 45 km (30 prev + 15 cur)
    const expectedBalance = Number((0 + 100 - ((30 + 15) / 30) * 6.49).toFixed(2))
    expect(result.balance).toBeCloseTo(expectedBalance, 1)
  })

  it('janela "Este Mês" usa a mesma fronteira operacional do sistema: 05h do dia 1 (Brasília) abre o mês', () => {
    const courier = makeCourier()

    const inMonth = calculateCanonicalCourierTotals({
      courier,
      periodFilter: 'month',
      telemetryBatches: [makeBatch('b_in', 10, monthStart.timestamp)],
      orders: [makeOrder('o_in', 'b_in', monthStart.timestamp)],
      advances: [],
      settings: null,
    })
    expect(inMonth.totalOfficialKm).toBeCloseTo(10, 1)

    const justBefore = calculateCanonicalCourierTotals({
      courier,
      periodFilter: 'month',
      telemetryBatches: [makeBatch('b_out', 10, monthStart.timestamp - 1)],
      orders: [makeOrder('o_out', 'b_out', monthStart.timestamp - 1)],
      advances: [makeAdvance('a_out', 50, monthStart.timestamp - 1)],
      settings: null,
    })
    // 1ms antes do início operacional do mês já é mês anterior: km e adiantamento não contam
    expect(justBefore.totalOfficialKm).toBe(0)
    expect(justBefore.totalAdvances).toBe(0)
  })
})

describe('Regressão dos bugs 0.0.647/0.0.648 (valores de km/combustível)', () => {
  it('km de lote duplicado conta 1x (dedup por route_batch_key) — sem dupla contagem por entrega', () => {
    const result = calculateCanonicalCourierTotals({
      courier: makeCourier(),
      periodFilter: 'all',
      telemetryBatches: [
        makeBatch('dup_batch', 40, currentMonthTs),
        makeBatch('dup_batch', 40, currentMonthTs),
      ],
      orders: [
        makeOrder('o1', 'dup_batch', currentMonthTs),
        makeOrder('o2', 'dup_batch', currentMonthTs),
      ],
      advances: [],
      settings: null,
    })

    // Duas entregas no MESMO lote de 40 km: o km do lote entra 1x, não 2x nem 80
    expect(result.totalOfficialKm).toBeCloseTo(40, 1)
    expect(result.batchesCount).toBe(1)
  })

  it('card KM Pagamento consome os campos canônicos (km_pagamento/combustivel_pagamento) da mesma fonte do saldo', () => {
    const balance = getCanonicalCourierBalance({
      courier: makeCourier(),
      periodFilter: 'month',
      telemetryBatches: [makeBatch('cur_batch', 15, currentMonthTs)],
      orders: [makeOrder('o_cur', 'cur_batch', currentMonthTs)],
      advances: [],
      settings: null,
    })

    expect(typeof balance.km_pagamento).toBe('number')
    expect(balance.km_pagamento).toBeGreaterThan(0)
    // O km pago nunca supera o km oficial do período
    expect(balance.km_pagamento).toBeLessThanOrEqual(balance.kmOficial + 0.001)
    // Desconto aplicado no pós-corte: desconto_km positivo e coerente
    expect(balance.desconto_km).toBeGreaterThanOrEqual(0)
    expect(balance.combustivel_pagamento).toBeGreaterThan(0)
    expect(balance.combustivel_pagamento).toBeLessThanOrEqual(balance.combustivel + 0.001)
    expect(balance.desconto_combustivel).toBeGreaterThanOrEqual(0)
  })
})

describe('calculateCarryOverBalance leva SOMENTE o saldo em dinheiro', () => {
  it('carry-over do mês anterior = adiantamentos anteriores - gasto oficial anterior; mês corrente não entra', () => {
    const carry = fuelAccountService.calculateCarryOverBalance({
      courierId: COURIER_ID,
      courierVehicleType: 'moto',
      advances: [
        makeAdvance('a_prev', 100, previousMonthTs),
        makeAdvance('a_cur', 50, currentMonthTs),
      ],
      orders: [
        makeOrder('o_prev', 'prev_batch', previousMonthTs),
        makeOrder('o_cur', 'cur_batch', currentMonthTs),
      ],
      settings: null,
    })

    // Somente o dinheiro do mês anterior (100 - combustível dos 30 km do mês anterior).
    // O adiantamento do mês corrente (50) e o km do mês corrente NÃO entram no carry-over.
    expect(carry).toBeCloseTo(100 - (30 / 30) * 6.49, 1)
  })
})
