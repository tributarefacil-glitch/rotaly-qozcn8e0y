/**
 * Teste de regressão da Auditoria de Pin na liberação de rota (regra do dono, 01/12).
 *
 * CASO ROBERTA (produção, lote 1 do Sandro de 01/12): o pin usado no planejamento
 * (-22.7019154,-43.2935413, geocodificação automática nunca calibrada) estava distorcido
 * vs o pin real (-22.7008164,-43.2905929). O entregador navegou a ~330 m do ponto real
 * porque a perna viária planejada chegou a ~2,6x a distância em linha reta.
 *
 * REGRA DO DONO: perna viária > 2,5x a linha reta (piso 800 m na direta) = pin suspeito,
 * sinalizado ANTES de liberar, com confirmação explícita (não bloqueio duro).
 */
import { describe, expect, it } from 'vitest'
import {
  PIN_AUDIT_ROAD_FACTOR,
  PIN_AUDIT_MIN_DIRECT_METERS,
  auditPinsForLegs,
  auditPinsForStops,
  isSuspectPinLegByRatio,
  type PinAuditLegInput,
} from '@/lib/pinAudit'
import { haversineDistanceMeters } from '@/lib/geo'

// Coordenadas reais do caso (produção):
const BASE_MAIS_SAUDAVEL = { lat: -22.6977499, lng: -43.2936013 } // Drogaria Pilar (base oficial)
const ROBERTA_WRONG_PIN = { lat: -22.7019154, lng: -43.2935413 } // pin do planejamento (errado)
const ROBERTA_REAL_PIN = { lat: -22.7008164, lng: -43.2905929 } // pin real (correção do GPS)

// Perna viária real medida na telemetria do dia 01/12 (id base -> Roberta com pin errado):
const ROBERTA_PLANNED_LEG_METERS = 1450 // ~2,6x a linha reta (fonte do alerta do dono)

const robertaLeg: PinAuditLegInput = {
  id: 'order-roberta-0112',
  name: 'Roberta',
  tracking_code: 'TRK-ROBERTA-0112',
  origin: BASE_MAIS_SAUDAVEL,
  destination: ROBERTA_WRONG_PIN,
  plannedRoadMeters: ROBERTA_PLANNED_LEG_METERS,
}

describe('pinAudit — caso Roberta (regra do dono: 2,5x, piso 800 m)', () => {
  it('sinaliza o caso Roberta: perna viária > 2,5x a linha reta do pin errado', () => {
    const direct = haversineDistanceMeters(
      ROBERTA_WRONG_PIN.lat,
      ROBERTA_WRONG_PIN.lng,
      ROBERTA_REAL_PIN.lat,
      ROBERTA_REAL_PIN.lng,
    )
    // Sanity do caso real: distância do erro de pin (~120 m) e navegação a ~330 m
    expect(direct).toBeGreaterThan(100)
    expect(direct).toBeLessThan(200)

    const result = auditPinsForLegs([robertaLeg])
    expect(result.hasSuspect).toBe(true)
    expect(result.findings).toHaveLength(1)
    expect(result.findings[0].name).toBe('Roberta')
    expect(result.findings[0].roadFactor).toBeGreaterThan(PIN_AUDIT_ROAD_FACTOR)
  })
})

describe('pinAudit — sem falso positivo (pins corretos)', () => {
  it('não sinaliza perna com pin real (corrigido) e mesma distância viária típica', () => {
    const result = auditPinsForLegs([
      {
        ...robertaLeg,
        destination: ROBERTA_REAL_PIN,
      },
    ])
    expect(result.hasSuspect).toBe(false)
    expect(result.findings).toHaveLength(0)
  })

  it('não sinaliza rota normal: pernas curtas próximas à base ficam sob o piso de 800 m', () => {
    const result = auditPinsForStops(BASE_MAIS_SAUDAVEL, [
      { id: 'a', name: 'Cliente A', lat: -22.6985, lng: -43.2941, plannedRoadMeters: 320 },
      { id: 'b', name: 'Cliente B', lat: -22.6992, lng: -43.295, plannedRoadMeters: 260 },
    ])
    expect(result.hasSuspect).toBe(false)
  })

  it('não sinaliza quando o km viário é proporcional à linha reta (fator <= 2,5x)', () => {
    const result = auditPinsForStops(BASE_MAIS_SAUDAVEL, [
      {
        id: 'ok',
        name: 'Cliente OK',
        lat: -22.715,
        lng: -43.31,
        plannedRoadMeters: 2600, // ~2,1x a direta (~1,24 km) => normal
      },
    ])
    expect(result.hasSuspect).toBe(false)
  })
})

describe('pinAudit — bordas do critério do dono', () => {
  it('respeita o piso: perna direta < 800 m nunca é suspeita, mesmo com fator alto', () => {
    // Linha reta ~222 m; viário 3x — abaixo do piso, não sinaliza
    expect(
      isSuspectPinLegByRatio(700, haversineDistanceMeters(-22.6977, -43.2936, -22.6989, -43.2944)),
    ).toBe(false)
  })

  it('sinaliza quando o fator excede 2,5x acima do piso', () => {
    expect(isSuspectPinLegByRatio(2600, 1000)).toBe(true) // 2,6x > 2,5x
    expect(isSuspectPinLegByRatio(2500, 1000)).toBe(false) // exatamente 2,5x não é estritamente maior
  })

  it('ignora perna sem km viário planejado ou sem coordenada (não inventa dado)', () => {
    const result = auditPinsForStops(BASE_MAIS_SAUDAVEL, [
      { id: 'sem-km', name: 'Sem KM', lat: -22.71, lng: -43.3, plannedRoadMeters: 0 },
      { id: 'sem-pin', name: 'Sem Pin', lat: null, lng: null, plannedRoadMeters: 2000 },
    ])
    expect(result.hasSuspect).toBe(false)
    expect(result.findings).toHaveLength(0)
  })

  it('usa as constantes do dono (2,5x / 800 m) — mudança de critério quebra este teste', () => {
    expect(PIN_AUDIT_ROAD_FACTOR).toBe(2.5)
    expect(PIN_AUDIT_MIN_DIRECT_METERS).toBe(800)
  })
})
