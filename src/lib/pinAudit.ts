/**
 * pinAudit.ts — Auditoria de pin na liberação/organização de rota (regra do dono, 01/12)
 *
 * Problema que originou a regra: o cliente Roberta foi navegado a ~330 m do ponto real
 * porque o pin do planejamento (geocodificação automática, nunca visitado) estava ~120 m
 * fora do endereço real e a perna viária planejada chegou a ~2,6x a distância direta.
 *
 * REGRA SOBERANA DO DONO (palavras dele):
 * "comparar km planejado da perna x distância em linha reta entre os pontos;
 *  perna > 2,5x a direta (piso 800 m) = pin suspeito sinalizado ANTES de liberar".
 *
 * SINALIZAÇÃO, NÃO BLOQUEIO: o liberador vê o alerta e assume o risco clicando
 * (confirmação explícita), para não travar a operação de pico.
 *
 * Classe de erro coberta (TODOS os pontos com a mesma guarda):
 *  1. Liberação de lote (RouteOptimizerModal — Salvar & Liberar)
 *  2. Recálculo de rota (recalcularLoteHelper / resequence viário)
 *  3. Navegação de pedido (CourierApp — abre Google Maps a partir do pin do pedido)
 */

import { haversineDistanceMeters } from '@/lib/geo'

/** Fator máximo tolerado entre km viário planejado e linha reta (regra do dono). */
export const PIN_AUDIT_ROAD_FACTOR = 2.5

/** Piso em metros: pernas mais curtas que isso nunca são sinalizadas (regra do dono). */
export const PIN_AUDIT_MIN_DIRECT_METERS = 800

export interface PinAuditLegInput {
  /** Identificador estável da parada (id do pedido). */
  id: string
  /** Nome para exibição no alerta (cliente). */
  name?: string
  /** Código de rastreio para exibição no alerta. */
  tracking_code?: string
  /** Coordenada de origem da perna (base ou parada anterior na sequência). */
  origin: { lat: number; lng: number }
  /** Coordenada de destino da perna (pin do cliente usado no planejamento). */
  destination: { lat: number; lng: number }
  /** km viário planejado da perna (distance_km do pedido ou step da otimização). */
  plannedRoadMeters: number
}

export interface SuspectPinFinding {
  id: string
  name: string
  tracking_code?: string
  /** km viário planejado da perna. */
  plannedKm: number
  /** distância em linha reta entre os pontos da perna. */
  directKm: number
  /** fator viário/direta desta perna. */
  roadFactor: number
}

export interface PinAuditResult {
  /** Existe pelo menos um pin suspeito na rota/lote. */
  hasSuspect: boolean
  /** Suspeitos no formato exigido pelo alerta de confirmação explícita. */
  findings: SuspectPinFinding[]
}

function toNumber(v: number | string | null | undefined): number | null {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/**
 * Critério do dono puro: perna viária > 2,5x a linha reta (piso 800 m na direta) = suspeita.
 * Exportado para testes de regressão e reuso em outros pontos da classe.
 */
export function isSuspectPinLegByRatio(plannedRoadMeters: number, directMeters: number): boolean {
  if (!Number.isFinite(plannedRoadMeters) || !Number.isFinite(directMeters)) return false
  if (directMeters < PIN_AUDIT_MIN_DIRECT_METERS) return false
  if (plannedRoadMeters <= 0) return false
  return plannedRoadMeters > directMeters * PIN_AUDIT_ROAD_FACTOR
}

/**
 * Audita todas as pernas de uma rota/lote ANTES de liberar.
 * Devolve os pins suspeitos pelo critério do dono (2,5x, piso 800 m).
 */
export function auditPinsForLegs(legs: PinAuditLegInput[]): PinAuditResult {
  const findings: SuspectPinFinding[] = []

  for (const leg of legs) {
    const oLat = toNumber(leg.origin?.lat)
    const oLng = toNumber(leg.origin?.lng)
    const dLat = toNumber(leg.destination?.lat)
    const dLng = toNumber(leg.destination?.lng)
    const planned = toNumber(leg.plannedRoadMeters)
    if (oLat === null || oLng === null || dLat === null || dLng === null || planned === null) {
      continue
    }
    if (planned <= 0) continue

    const directMeters = haversineDistanceMeters(oLat, oLng, dLat, dLng)
    if (isSuspectPinLegByRatio(planned, directMeters)) {
      findings.push({
        id: leg.id,
        name: leg.name || 'Cliente',
        tracking_code: leg.tracking_code,
        plannedKm: Number((planned / 1000).toFixed(2)),
        directKm: Number((directMeters / 1000).toFixed(2)),
        roadFactor: Number((planned / Math.max(directMeters, 1)).toFixed(2)),
      })
    }
  }

  return { hasSuspect: findings.length > 0, findings }
}

export interface PinAuditStop {
  id: string
  name?: string
  tracking_code?: string
  /** Coordenada do pin usado no planejamento (pedido/cliente). */
  lat: number | string | null | undefined
  lng: number | string | null | undefined
  /** Perna viária planejada em metros (distance_km*1000 do pedido ou step da otimização). */
  plannedRoadMeters?: number | string | null
}

/**
 * Atalho para o caso mais comum: rota sequenciada saindo de uma origem (base/parada anterior)
 * com a perna viária planejada em cada parada. Mantém a MESMA guarda nos 3 pontos da classe.
 */
export function auditPinsForStops(
  origin: { lat: number; lng: number },
  stopsInOrder: PinAuditStop[],
): PinAuditResult {
  let cursor = origin
  const legs: PinAuditLegInput[] = []
  for (const stop of stopsInOrder) {
    const dLat = toNumber(stop.lat)
    const dLng = toNumber(stop.lng)
    const planned = toNumber(stop.plannedRoadMeters)
    if (dLat === null || dLng === null || planned === null || planned <= 0) {
      // Sem coordenada ou sem km planejado: não audita esta perna (guarda não inventa dado).
      continue
    }
    legs.push({
      id: stop.id,
      name: stop.name,
      tracking_code: stop.tracking_code,
      origin: cursor,
      destination: { lat: dLat, lng: dLng },
      plannedRoadMeters: planned,
    })
    cursor = { lat: dLat, lng: dLng }
  }
  return auditPinsForLegs(legs)
}
