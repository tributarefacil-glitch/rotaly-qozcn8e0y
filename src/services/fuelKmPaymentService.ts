/**
 * src/services/fuelKmPaymentService.ts
 *
 * Motor Único e Canônico de KM e Pagamento de Combustível do Rotaly.
 *
 * Regras vigentes (permanentes):
 * 1. Base de pagamento é SEMPRE o KM VIÁRIO oficial (decisão 20/10).
 * 2. Deduplicação estrita por route_batch_key (agrupa por lote, volta à base 1x).
 * 3. Prioridade canônica para km_viario_total da telemetria de lote ou max(total_route_with_return_km).
 * 4. Desconto de combustível (decisão 12/2026): FIXO e AUTOMÁTICO de 5% (fator 0,95)
 *    sobre o km oficial para lotes pós-corte 26/10. O desconto manual mensal
 *    (app_settings) só pode AUMENTAR acima do piso de 5%, nunca diminuir.
 * 5. Bicicleta: isento de km e combustível (R$ 0,00).
 * 6. Moto: consumo app_settings (padrão 30 km/L) e preço app_settings (padrão R$ 6,39).
 *
 * NOTA (10/11/2026): os defaults numéricos não vivem mais neste arquivo — vêm de
 * src/lib/fuelDefaults.ts, junto com a função resolveFuelParams, que centraliza a
 * precedência (entregador > veículo > empresa > padrão). Antes, o mesmo R$ 6,49 estava
 * escrito em 31 pontos de 9 arquivos e divergia do preço real praticado.
 */

import { AppSettingsRecord, OrderRecord, UserRecord } from '@/types/delivery'
import {
  isPostFuelPaymentCutoff,
  resolveFuelDiscountPct,
} from '@/services/canonicalCourierTotalsService'
import { deriveRouteBatchKey } from '@/lib/routeBatchHelper'
import { getOperationalWeekRange, isCurrentMonthInTz, isSameDayInTz } from '@/lib/operationalWindow'
import { resolveFuelParams } from '@/lib/fuelDefaults'

export interface FuelPaymentBatchInput {
  order: OrderRecord
  batchKey?: string
  roadKm?: number
  gpsKm?: number
  dateRaw?: string | number | Date
  canonicalBatchTelem?: {
    km_viario_total?: number
    km_oficial?: number
    km_gps_total?: number
  } | null
}

export interface CalculateFuelKmPaymentParams {
  orders?: OrderRecord[]
  batchInputs?: FuelPaymentBatchInput[]
  courier?: {
    id?: string
    name?: string
    vehicle_type?: string
    consumption_kml?: number
    fuel_price?: number
  } | null
  periodFilter?: 'today' | 'week' | 'month' | 'previous_month' | 'all' | 'custom' | string
  customStartDate?: string
  customEndDate?: string
  referenceDate?: Date
  manualDiscountPct?: number
  settings?: AppSettingsRecord | null
}

export interface FuelKmPaymentResult {
  kmViarioOficial: number
  kmPagamento: number
  combustivelPagamento: number
  combustivelViarioOficial: number
  descontoKm: number
  descontoCombustivel: number
  appliedDiscountPct: number
  isBicycle: boolean
  deliveriesCount: number
  batchesCount: number
}

/**
 * Converte orders simples em FuelPaymentBatchInput com derivação de batchKey e km
 */
export function buildBatchInputsFromOrders(orders: OrderRecord[]): FuelPaymentBatchInput[] {
  const knownKeys = new Set<string>()
  return orders.map((order) => {
    const bKey = deriveRouteBatchKey(order, knownKeys, order.courier_id)
    knownKeys.add(bKey)

    const roadKm =
      typeof order.total_route_with_return_km === 'number' && order.total_route_with_return_km > 0
        ? order.total_route_with_return_km
        : typeof order.distance_km === 'number'
          ? order.distance_km + (order.return_trip_km || 0)
          : 0

    return {
      order,
      batchKey: bKey,
      roadKm,
      gpsKm: 0,
      dateRaw: order.route_finished_at || order.actual_arrival || order.created,
      canonicalBatchTelem: null,
    }
  })
}

/**
 * Calcula os totais canônicos de km e combustível a partir do motor único unificado.
 */
export function calculateFuelKmPayment(params: CalculateFuelKmPaymentParams): FuelKmPaymentResult {
  const {
    orders,
    batchInputs: explicitBatchInputs,
    courier: rawCourier,
    periodFilter = 'month',
    customStartDate,
    customEndDate,
    referenceDate = new Date(),
    manualDiscountPct,
    settings,
  } = params

  const courier = rawCourier as
    | {
        id?: string
        name?: string
        vehicle_type?: string
        consumption_kml?: number
        fuel_price?: number
      }
    | null
    | undefined

  const isBicycle = courier?.vehicle_type === 'bicicleta' || courier?.vehicle_type === 'bicycle'

  if (isBicycle) {
    return {
      kmViarioOficial: 0,
      kmPagamento: 0,
      combustivelPagamento: 0,
      combustivelViarioOficial: 0,
      descontoKm: 0,
      descontoCombustivel: 0,
      appliedDiscountPct: resolveFuelDiscountPct(manualDiscountPct),
      isBicycle: true,
      deliveriesCount: (orders || explicitBatchInputs || []).length,
      batchesCount: 0,
    }
  }

  const inputs: FuelPaymentBatchInput[] =
    explicitBatchInputs && explicitBatchInputs.length > 0
      ? explicitBatchInputs
      : orders && orders.length > 0
        ? buildBatchInputsFromOrders(orders)
        : []

  // Filtragem de período de acordo com fuso Brasília
  const now = referenceDate
  const filteredInputs = inputs.filter((item) => {
    const rawDate = item.dateRaw || item.order.route_finished_at || item.order.created
    if (!rawDate) return false
    const d = new Date(rawDate)
    const t = d.getTime()
    if (isNaN(t)) return false

    if (periodFilter === 'all') return true

    if (periodFilter === 'today') {
      return isSameDayInTz(d, now)
    }

    if (periodFilter === 'month') {
      return isCurrentMonthInTz(d, now)
    }

    if (periodFilter === 'custom' && customStartDate) {
      const startT = new Date(`${customStartDate}T00:00:00-03:00`).getTime()
      const endT = new Date(`${customEndDate || customStartDate}T23:59:59-03:00`).getTime()
      return t >= startT && t <= endT
    }

    if (periodFilter === 'week') {
      // BUG 1 corrigido: antes montava segunda-feira ad hoc (getDay/setDate),
      // dependendo do fuso da máquina que executava o cálculo. Agora usa a
      // janela operacional canônica de 7 dias de Brasília (05h do dia
      // operacional de 6 dias atrás até 23h59 do dia operacional de hoje).
      const weekWindow = getOperationalWeekRange(now)
      return t >= weekWindow.start && t <= weekWindow.end
    }

    return true
  })

  // Agrupamento por lote (route_batch_key)
  const batchMap = new Map<string, FuelPaymentBatchInput[]>()
  filteredInputs.forEach((item) => {
    const bKey =
      item.batchKey || deriveRouteBatchKey(item.order, batchMap.keys(), item.order.courier_id)
    const list = batchMap.get(bKey) || []
    list.push(item)
    batchMap.set(bKey, list)
  })

  // Piso imutável de 5%: configuração menor é elevada a 5%; maior é respeitada.
  const effectiveDiscountPct = resolveFuelDiscountPct(manualDiscountPct)
  const discountFactor = Math.max(0, 1 - effectiveDiscountPct / 100)

  let roadKmTotal = 0
  let kmPagamentoTotal = 0

  batchMap.forEach((batchRows) => {
    const canonicalTelemRec = batchRows.find((r) => r.canonicalBatchTelem)?.canonicalBatchTelem

    const telemViarioKm =
      canonicalTelemRec && typeof canonicalTelemRec.km_viario_total === 'number'
        ? canonicalTelemRec.km_viario_total
        : canonicalTelemRec && typeof canonicalTelemRec.km_oficial === 'number'
          ? canonicalTelemRec.km_oficial
          : 0

    const maxOrderReturnKm = batchRows.reduce((max, r) => {
      const km =
        typeof r.order?.total_route_with_return_km === 'number'
          ? r.order.total_route_with_return_km
          : 0
      return Math.max(max, km)
    }, 0)

    const bRoad =
      telemViarioKm > 0
        ? telemViarioKm
        : maxOrderReturnKm > 0
          ? maxOrderReturnKm
          : batchRows.reduce((sum, r) => sum + (r.roadKm || 0), 0)

    const earliestCreatedTs = batchRows.reduce((min, r) => {
      const t = r.dateRaw ? new Date(r.dateRaw).getTime() : 0
      return t > 0 && t < min ? t : min
    }, Number.MAX_SAFE_INTEGER)

    const isDiscountPostCutoff = isPostFuelPaymentCutoff(earliestCreatedTs)
    const bKmPagamento = isDiscountPostCutoff ? bRoad * discountFactor : bRoad

    roadKmTotal += bRoad
    kmPagamentoTotal += bKmPagamento
  })

  const finalRoadKm = Number(roadKmTotal.toFixed(1))
  const finalKmPagamento = Number(kmPagamentoTotal.toFixed(1))

  // BUG CORRIGIDO (2026-11-10): este arquivo lia `settings.consumption_kml` e
  // `settings.fuel_price` — campos que NÃO existem na coleção app_settings. Os reais são
  // fuel_consumption_kml, fuel_price_per_liter, moto_consumption_kml e moto_fuel_price.
  // Resultado do bug: mesmo com os parâmetros preenchidos no banco, o cálculo SEMPRE caía
  // no valor padrão do código. Agora resolve por resolveFuelParams(), com a precedência
  // canônica compartilhada com useCourierFuelMetrics.ts (entregador > veículo > empresa > padrão).
  const resolvedFuel = resolveFuelParams({
    vehicleType: courier?.vehicle_type,
    courierConsumptionKml: courier?.consumption_kml,
    courierFuelPrice: courier?.fuel_price,
    settings: (settings || null) as Record<string, unknown> | null,
  })
  const motoConsumption = resolvedFuel.consumptionKml
  const motoPrice = resolvedFuel.pricePerLiter

  const combustivelPagamentoTotal = Number(
    ((finalKmPagamento / motoConsumption) * motoPrice).toFixed(2),
  )
  const combustivelViarioTotal = Number(((finalRoadKm / motoConsumption) * motoPrice).toFixed(2))

  const descontoKm = Number((finalRoadKm - finalKmPagamento).toFixed(1))
  const descontoCombustivel = Number(
    (combustivelViarioTotal - combustivelPagamentoTotal).toFixed(2),
  )

  return {
    kmViarioOficial: finalRoadKm,
    kmPagamento: finalKmPagamento,
    combustivelPagamento: combustivelPagamentoTotal,
    combustivelViarioOficial: combustivelViarioTotal,
    descontoKm,
    descontoCombustivel,
    appliedDiscountPct: effectiveDiscountPct,
    isBicycle: false,
    deliveriesCount: filteredInputs.length,
    batchesCount: batchMap.size,
  }
}

/**
 * Alias canônico oficial para unificação em todas as telas (KmAuditReport, AdminDashboard, CourierDeliveryHistoryModal)
 */
export const calculateCanonicalFuelKmPayment = calculateFuelKmPayment
