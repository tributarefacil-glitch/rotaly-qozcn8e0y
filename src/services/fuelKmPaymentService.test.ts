/**
 * src/services/fuelKmPaymentService.test.ts
 *
 * TESTES DE REGRESSÃO do MOTOR CANÔNICO de KM e PAGAMENTO DE COMBUSTÍVEL.
 *
 * Contexto: em 10/11/2026 o Rotaly pagou errado porque o cálculo lia campos que NÃO
 * existem na coleção `app_settings` (`consumption_kml` / `fuel_price`) em vez dos reais
 * (`moto_consumption_kml` / `moto_fuel_price`). O parâmetro gravado pelo Admin era
 * ignorado e o sistema caía no default do código (R$ 6,49 em vez de R$ 6,39).
 *
 * Em 12/2026, com a decisão do dono de "desconto fixo e automático de 5%", o piso
 * passou a valer para lote pós-corte 26/10 (fator 0,95). Lote pré-corte fica
 * integral — o fator 0,85 antigo só vive em lotes já GRAVADOS antes do corte
 * (o motor nunca re-aplica 15% em lote novo).
 *
 * Estes testes travam as regras que não podem voltar a quebrar silenciosamente:
 *  1. Bicicleta é isenta (R$ 0,00) mesmo com km na rota.
 *  2. Piso de 5% (fator 0,95) vale a partir do corte de 26/10/2026, pela data do LOTE;
 *     lote pré-corte fica integral (sem desconto aplicado no cálculo).
 *  3. Piso imutável: desconto manual abaixo de 5% é ELEVADO a 5%; manual maior (10%) respeitado.
 *  4. Desvio de GPS nunca aumenta o pagamento (paga a rota planejada).
 *  5. Deduplicação por lote: uma volta à base por lote, não uma por pedido.
 *  6. Filtro de período: pedido de outro mês não entra no total.
 *  7. O valor final em R$ confere centavo a centavo.
 */

import { describe, it, expect } from 'vitest'
import { calculateFuelKmPayment } from '@/services/fuelKmPaymentService'
import {
  FUEL_PAYMENT_DISCOUNT_CUTOFF_DATE,
  FUEL_PAYMENT_MIN_DISCOUNT_PCT,
} from '@/services/canonicalCourierTotalsService'
import type { AppSettingsRecord, OrderRecord } from '@/types/delivery'

// ─────────────────────────────────────────────────────────────────────────────
// Fixtures
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Pedido mínimo, com apenas os campos que o motor de pagamento realmente toca.
 * O tipo real tem dezenas de campos opcionais; o cast isola o teste do resto do schema.
 */
function makeOrder(over: Partial<OrderRecord> & Record<string, unknown> = {}): OrderRecord {
  return {
    id: 'ord_test',
    collectionId: 'orders_col',
    collectionName: 'orders',
    customer_id: 'cust_1',
    courier_id: 'courier_edson',
    status: 'delivered',
    tracking_code: 'TRK-TEST-001',
    created: '2026-11-05 10:00:00.000Z',
    route_started_at: '2026-11-05 09:00:00.000Z',
    route_finished_at: '2026-11-05 11:00:00.000Z',
    distance_km: 10,
    return_trip_km: 5,
    total_route_with_return_km: 15,
    route_batch_key: 'rb_courier_edson_20261105_540',
    ...over,
  } as unknown as OrderRecord
}

const MOTO = { vehicle_type: 'moto' as const }
const BICICLETA = { vehicle_type: 'bicicleta' as const }

/**
 * app_settings mínimo, com apenas os campos que o motor de pagamento realmente lê
 * (moto_consumption_kml / moto_fuel_price). O tipo real exige key + RecordModel;
 * o cast isola o teste do resto do schema — mesmo padrão do makeOrder acima.
 */
function makeSettings(
  over: Partial<AppSettingsRecord> & Record<string, unknown> = {},
): AppSettingsRecord {
  return {
    id: 'settings_test',
    collectionId: 'app_settings_col',
    collectionName: 'app_settings',
    key: 'fuel',
    fuel_price_per_liter: 6.39,
    fuel_consumption_kml: 30,
    moto_fuel_price: 6.39,
    moto_consumption_kml: 30,
    ...over,
  } as unknown as AppSettingsRecord
}

// Datas de referência (fuso Brasília, -03:00)
const ANTES_DO_CORTE = new Date('2026-10-20T12:00:00-03:00') // 20/10 — lote integral
const DEPOIS_DO_CORTE = new Date('2026-11-05T12:00:00-03:00') // 05/11 — piso de 5% (0,95)

// ─────────────────────────────────────────────────────────────────────────────
// 0. Constantes do corte e do piso
// ─────────────────────────────────────────────────────────────────────────────

describe('Constantes do piso de desconto e do corte', () => {
  it('corte é 26/10/2026 e piso é 5%', () => {
    expect(FUEL_PAYMENT_DISCOUNT_CUTOFF_DATE).toBe('2026-10-26')
    expect(FUEL_PAYMENT_MIN_DISCOUNT_PCT).toBe(5)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 1. Bicicleta isenta
// ─────────────────────────────────────────────────────────────────────────────

describe('calculateFuelKmPayment — bicicleta é isenta', () => {
  it('paga R$ 0,00 mesmo com km na rota', () => {
    const r = calculateFuelKmPayment({
      orders: [makeOrder({ total_route_with_return_km: 42 })],
      courier: BICICLETA,
      periodFilter: 'all',
      referenceDate: DEPOIS_DO_CORTE,
      settings: null,
    })

    expect(r.isBicycle).toBe(true)
    expect(r.kmPagamento).toBe(0)
    expect(r.combustivelPagamento).toBe(0)
    expect(r.combustivelViarioOficial).toBe(0)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 2. Corte de 26/10/2026 — piso de 5% (fator 0,95) pós-corte; pré-corte fica integral
// ─────────────────────────────────────────────────────────────────────────────

describe('calculateFuelKmPayment — corte de 26/10/2026: piso de 5% no km oficial', () => {
  it('ANTES do corte: lote pré-26/10 fica integral (sem desconto no cálculo)', () => {
    const r = calculateFuelKmPayment({
      orders: [
        makeOrder({
          id: 'ord_pre',
          created: '2026-10-20 10:00:00.000Z',
          route_started_at: '2026-10-20 09:00:00.000Z',
          route_finished_at: '2026-10-20 11:00:00.000Z',
          route_batch_key: 'rb_courier_edson_20261020_540',
          total_route_with_return_km: 20,
        }),
      ],
      courier: MOTO,
      periodFilter: 'all',
      referenceDate: ANTES_DO_CORTE,
      settings: null,
    })

    expect(r.kmViarioOficial).toBe(20)
    expect(r.kmPagamento).toBe(20) // integral — regra antiga do lote pré-corte
    expect(r.descontoKm).toBe(0)
  })

  it('DEPOIS do corte: paga 95% do km viário (piso de 5%)', () => {
    const r = calculateFuelKmPayment({
      orders: [makeOrder({ total_route_with_return_km: 20 })],
      courier: MOTO,
      periodFilter: 'all',
      referenceDate: DEPOIS_DO_CORTE,
      settings: null,
    })

    expect(r.kmViarioOficial).toBe(20)
    expect(r.kmPagamento).toBe(19) // 20 × 0,95
    expect(r.descontoKm).toBe(1)
    expect(r.appliedDiscountPct).toBe(5)
  })

  it('o desconto vale pelo início do LOTE, não pela data que o filtro usou', () => {
    // Lote que começou antes do corte e terminou depois: pela regra, vale a data mais
    // antiga do lote (earliestCreatedTs), então NÃO sofre o desconto.
    const r = calculateFuelKmPayment({
      orders: [
        makeOrder({
          id: 'ord_virada',
          created: '2026-10-25 23:00:00.000Z',
          route_started_at: '2026-10-25 23:00:00.000Z',
          route_finished_at: '2026-10-26 02:00:00.000Z',
          route_batch_key: 'rb_courier_edson_20261025_1380',
          total_route_with_return_km: 10,
        }),
      ],
      courier: MOTO,
      periodFilter: 'all',
      referenceDate: DEPOIS_DO_CORTE,
      settings: null,
    })

    expect(r.kmPagamento).toBe(10) // 25/10 < 26/10 → integral
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 2b. Piso imutável de 5% — manual menor é elevado, manual maior é respeitado
// ─────────────────────────────────────────────────────────────────────────────

describe('calculateFuelKmPayment — piso imutável de 5%', () => {
  it('desconto manual de 3% é ELEVADO ao piso de 5%', () => {
    const r = calculateFuelKmPayment({
      orders: [makeOrder({ total_route_with_return_km: 20 })],
      courier: MOTO,
      periodFilter: 'all',
      referenceDate: DEPOIS_DO_CORTE,
      manualDiscountPct: 3,
      settings: null,
    })

    expect(r.appliedDiscountPct).toBe(5)
    expect(r.kmPagamento).toBe(19) // 20 × 0,95
    expect(r.descontoKm).toBe(1)
  })

  it('desconto manual de 2,9% (decimal) também é elevado ao piso', () => {
    const r = calculateFuelKmPayment({
      orders: [makeOrder({ total_route_with_return_km: 20 })],
      courier: MOTO,
      periodFilter: 'all',
      referenceDate: DEPOIS_DO_CORTE,
      manualDiscountPct: 2.9,
      settings: null,
    })

    expect(r.appliedDiscountPct).toBe(5)
    expect(r.kmPagamento).toBe(19)
  })

  it('desconto manual de 10% é RESPEITADO (fica acima do piso)', () => {
    const r = calculateFuelKmPayment({
      orders: [makeOrder({ total_route_with_return_km: 20 })],
      courier: MOTO,
      periodFilter: 'all',
      referenceDate: DEPOIS_DO_CORTE,
      manualDiscountPct: 10,
      settings: null,
    })

    expect(r.appliedDiscountPct).toBe(10)
    expect(r.kmPagamento).toBe(18) // 20 × 0,90
    expect(r.descontoKm).toBe(2)
  })

  it('desconto manual exatamente 5% mantém o piso (não desce nem sobe)', () => {
    const r = calculateFuelKmPayment({
      orders: [makeOrder({ total_route_with_return_km: 20 })],
      courier: MOTO,
      periodFilter: 'all',
      referenceDate: DEPOIS_DO_CORTE,
      manualDiscountPct: 5,
      settings: null,
    })

    expect(r.appliedDiscountPct).toBe(5)
    expect(r.kmPagamento).toBe(19)
  })

  it('desconto manual não afeta lote pré-corte (fica integral)', () => {
    const r = calculateFuelKmPayment({
      orders: [
        makeOrder({
          id: 'ord_pre',
          created: '2026-10-20 10:00:00.000Z',
          route_started_at: '2026-10-20 09:00:00.000Z',
          route_finished_at: '2026-10-20 11:00:00.000Z',
          route_batch_key: 'rb_courier_edson_20261020_540',
          total_route_with_return_km: 20,
        }),
      ],
      courier: MOTO,
      periodFilter: 'all',
      referenceDate: ANTES_DO_CORTE,
      manualDiscountPct: 10,
      settings: null,
    })

    expect(r.kmPagamento).toBe(20) // integral — manual maior não alcança lote pré-corte
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 3. Desvio de GPS nunca aumenta o pagamento
// ─────────────────────────────────────────────────────────────────────────────

describe('calculateFuelKmPayment — paga a ROTA PLANEJADA, não o desvio', () => {
  it('gpsKm maior que o km planejado NÃO aumenta o pagamento', () => {
    // Regra confirmada pelo dono: desvio é responsabilidade do entregador.
    // Se alguém reintroduzir Math.max(km_viario, km_gps), este teste quebra.
    const r = calculateFuelKmPayment({
      batchInputs: [
        {
          order: makeOrder({ total_route_with_return_km: 20 }),
          batchKey: 'rb_courier_edson_20261105_540',
          roadKm: 20,
          gpsKm: 45, // desvio enorme
          dateRaw: '2026-11-05 10:00:00.000Z',
          canonicalBatchTelem: { km_viario_total: 20, km_gps_total: 45 },
        },
      ],
      courier: MOTO,
      periodFilter: 'all',
      referenceDate: DEPOIS_DO_CORTE,
      settings: null,
    })

    expect(r.kmViarioOficial).toBe(20)
    expect(r.kmPagamento).toBe(19) // 20 × 0,95 — o 45 do GPS é ignorado
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 4. Deduplicação por lote
// ─────────────────────────────────────────────────────────────────────────────

describe('calculateFuelKmPayment — deduplicação por lote de rota', () => {
  it('3 pedidos do MESMO lote contam a volta à base UMA vez, não três', () => {
    // Sem deduplicação o km triplicaria e o entregador receberia por uma viagem
    // que ele fez uma vez. Era o caso "736,8 km em vez de ~130-150 km" já visto.
    const mesmoLote = 'rb_courier_edson_20261105_540'
    const orders = [
      makeOrder({ id: 'o1', route_batch_key: mesmoLote, total_route_with_return_km: 30 }),
      makeOrder({ id: 'o2', route_batch_key: mesmoLote, total_route_with_return_km: 30 }),
      makeOrder({ id: 'o3', route_batch_key: mesmoLote, total_route_with_return_km: 30 }),
    ]

    const r = calculateFuelKmPayment({
      orders,
      courier: MOTO,
      periodFilter: 'all',
      referenceDate: DEPOIS_DO_CORTE,
      settings: null,
    })

    expect(r.batchesCount).toBe(1) // um lote
    expect(r.deliveriesCount).toBe(3) // três entregas
    expect(r.kmViarioOficial).toBe(30) // não 90
  })

  it('lotes diferentes somam normalmente', () => {
    const orders = [
      makeOrder({
        id: 'a1',
        route_batch_key: 'rb_courier_edson_20261105_540',
        total_route_with_return_km: 20,
      }),
      makeOrder({
        id: 'a2',
        route_batch_key: 'rb_courier_edson_20261105_900',
        total_route_with_return_km: 15,
      }),
    ]

    const r = calculateFuelKmPayment({
      orders,
      courier: MOTO,
      periodFilter: 'all',
      referenceDate: DEPOIS_DO_CORTE,
      settings: null,
    })

    expect(r.batchesCount).toBe(2)
    expect(r.kmViarioOficial).toBe(35) // 20 + 15
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 5. Filtro de período
// ─────────────────────────────────────────────────────────────────────────────

describe('calculateFuelKmPayment — filtro de período', () => {
  it('pedido de outubro não entra no total de novembro', () => {
    const orders = [
      makeOrder({
        id: 'nov',
        route_batch_key: 'rb_c_20261105_540',
        created: '2026-11-05 10:00:00.000Z',
        route_started_at: '2026-11-05 09:00:00.000Z',
        route_finished_at: '2026-11-05 11:00:00.000Z',
        total_route_with_return_km: 10,
      }),
      makeOrder({
        id: 'out',
        route_batch_key: 'rb_c_20261015_540',
        created: '2026-10-15 10:00:00.000Z',
        route_started_at: '2026-10-15 09:00:00.000Z',
        // dateRaw do motor = route_finished_at ?? created: precisa ser de outubro também,
        // senão o pedido herda a data do fixture e entra no mês errado.
        route_finished_at: '2026-10-15 11:00:00.000Z',
        total_route_with_return_km: 99,
      }),
    ]

    const r = calculateFuelKmPayment({
      orders,
      courier: MOTO,
      periodFilter: 'month',
      referenceDate: DEPOIS_DO_CORTE, // novembro
      settings: null,
    })

    expect(r.deliveriesCount).toBe(1) // só o de novembro
    expect(r.kmViarioOficial).toBe(10) // o de 99 km ficou fora
  })

  it('periodFilter "all" traz tudo', () => {
    const orders = [
      makeOrder({
        id: 'nov',
        route_batch_key: 'rb_c_20261105_540',
        route_started_at: '2026-11-05 09:00:00.000Z',
        route_finished_at: '2026-11-05 11:00:00.000Z',
        created: '2026-11-05 10:00:00.000Z',
        total_route_with_return_km: 10,
      }),
      makeOrder({
        id: 'out',
        route_batch_key: 'rb_c_20261015_540',
        route_started_at: '2026-10-15 09:00:00.000Z',
        route_finished_at: '2026-10-15 11:00:00.000Z',
        created: '2026-10-15 10:00:00.000Z',
        total_route_with_return_km: 10,
      }),
    ]

    const r = calculateFuelKmPayment({
      orders,
      courier: MOTO,
      periodFilter: 'all',
      referenceDate: DEPOIS_DO_CORTE,
      settings: null,
    })

    expect(r.deliveriesCount).toBe(2)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 6. Cálculo final em reais — o número que o entregador recebe
// ─────────────────────────────────────────────────────────────────────────────

describe('calculateFuelKmPayment — o valor em R$ que sai para o entregador', () => {
  it('cenário completo: 17,20 km, 30 km/L e R$ 6,39 — confere centavo', () => {
    // Lote real do Edson (Duque de Caxias), base da auditoria de 10/11.
    const r = calculateFuelKmPayment({
      orders: [
        makeOrder({
          id: 'lote_edson',
          route_batch_key: 'rb_courier_edson_20261105_540',
          total_route_with_return_km: 17.2,
          route_started_at: '2026-11-05 09:00:00.000Z',
          created: '2026-11-05 09:00:00.000Z',
        }),
      ],
      courier: MOTO,
      periodFilter: 'all',
      referenceDate: DEPOIS_DO_CORTE,
      settings: makeSettings({ moto_consumption_kml: 30, moto_fuel_price: 6.39 }),
    })

    expect(r.kmViarioOficial).toBe(17.2)
    expect(r.kmPagamento).toBe(16.3) // 17,2 × 0,95 = 16,34 → 16,3 (1 casa)
    // combustível = (16,3 / 30) × 6,39 = 3,4719 → R$ 3,47
    expect(r.combustivelPagamento).toBe(3.47)
    // viário cheio = (17,2 / 30) × 6,39 = 3,6636 → R$ 3,66
    expect(r.combustivelViarioOficial).toBe(3.66)
    expect(r.descontoCombustivel).toBe(0.19) // 3,66 - 3,47
  })

  it('mudar o preço do litro em app_settings muda o pagamento (parametrização viva)', () => {
    const base = {
      orders: [makeOrder({ total_route_with_return_km: 17.2 })],
      courier: MOTO,
      periodFilter: 'all' as const,
      referenceDate: DEPOIS_DO_CORTE,
    }

    const barato = calculateFuelKmPayment({
      ...base,
      settings: makeSettings({ moto_consumption_kml: 30, moto_fuel_price: 5.0 }),
    })
    const caro = calculateFuelKmPayment({
      ...base,
      settings: makeSettings({ moto_consumption_kml: 30, moto_fuel_price: 7.0 }),
    })

    // Se o parâmetro fosse ignorado (o bug de 10/11), os dois dariam o mesmo valor.
    expect(caro.combustivelPagamento).toBeGreaterThan(barato.combustivelPagamento)
    expect(barato.combustivelPagamento).toBe(2.72) // (16,3/30)×5,00 = 2,71667 → 2,72
    expect(caro.combustivelPagamento).toBe(3.8) // (16,3/30)×7,00 = 3,80333 → 3,80
  })

  it('lista vazia devolve zero, não NaN nem Infinity', () => {
    const r = calculateFuelKmPayment({
      orders: [],
      courier: MOTO,
      periodFilter: 'all',
      referenceDate: DEPOIS_DO_CORTE,
      settings: null,
    })

    expect(r.kmViarioOficial).toBe(0)
    expect(r.kmPagamento).toBe(0)
    expect(r.combustivelPagamento).toBe(0)
    expect(Number.isNaN(r.combustivelPagamento)).toBe(false)
  })
})
