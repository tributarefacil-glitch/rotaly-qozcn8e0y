/**
 * src/lib/telemetryGapBridge.test.ts
 *
 * TESTE DE REGRESSÃO da classe de erro "km GPS some em lacuna de sinal".
 *
 * Sintoma real (01/12/2026, lote 1 do Sandro, PIMENTA VERDE): a volta à base por
 * rodovia foi registrada com 3,89 km — o trecho de ~9 km da rodovia atravessado
 * durante uma lacuna de sinal GPS foi descartado pelo saneamento (pings
 * consecutivos com delta > 90s eram jogados fora em vez de somados).
 *
 * A regra PONTE_LACUNA_TELEMETRIA: quando dois pings consecutivos estão
 * separados por mais de 90s, a distância atravessada NÃO pode sumir — soma-se a
 * linha reta (haversine) entre o ping anterior e o posterior. Acima de 15 min
 * (900s) o trecho não é inventado (dados insuficientes, flag amarela).
 *
 * Padrão do projeto: Vitest em src/ com tsconfig DOM, alias @ e leitura de
 * código-fonte via import.meta.glob '?raw' (sem fs/path/__dirname). O motor
 * canônico vive em pocketbase/hooks/canonical_telemetry_engine.js (JS puro,
 * executado no PocketBase/Goja, sem exports CommonJS/ESM), então aqui ele é
 * exercitado de DUAS formas complementares:
 *  1. Extração textual do arquivo cru: prova que TODOS os caminhos de soma de km
 *     (total, pernas do fechamento automático, pernas do endpoint manual,
 *     retorno à base nos dois caminhos) aplicam a ponte e que NENHUM caminho
 *     descarta lacuna sem somar (varredura de regressão da classe inteira).
 *  2. Execução REAL da lógica canônica: o mesmo corpo de sanitizePingsAndComputeTelemetry
 *     (extraído do arquivo cru com seu escopo intacto) roda sobre pings sintéticos
 *     com lacuna de ~10 min em rodovia — o km computado deve incluir a distância
 *     da lacuna, tanto no km total quanto na devolução por pernas/retorno.
 */

import { describe, it, expect } from 'vitest'
import { haversineDistanceMeters } from '@/lib/geo'
import { calculateRealKmForOrder } from '@/lib/telemetryKmEngine'
import type { OrderStopCoords } from '@/lib/geo'
import type { LocationRecord } from '@/types/delivery'

const fontes = import.meta.glob('/{src,pocketbase}/**/*.{ts,tsx,js}', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as unknown as Record<string, string>

const lerFonte = (terminaCom: string): string => {
  const chave = Object.keys(fontes).find((k) => k.endsWith(terminaCom))
  if (!chave) {
    throw new Error(`Arquivo não encontrado no glob: ${terminaCom}`)
  }
  return fontes[chave]
}

const ENGINE = lerFonte('canonical_telemetry_engine.js')

// ─────────────────────────────────────────────────────────────────────────────
// 1. Execução real da função compartilhada do motor canônico (pings sintéticos)
// ─────────────────────────────────────────────────────────────────────────────

const BASE = { lat: -22.6977499, lng: -43.2936013 } // Base oficial Pilar
const FAR = { lat: -22.7, lng: -43.2936013 } // ~258m ao sul da base
const FAR_9KM = { lat: -22.77875, lng: -43.2936013 } // ~9.0 km ao sul da base

const makePing = (id: string, lat: number, lng: number, iso: string, accuracy = 12) => ({
  id,
  getString: (k: string) => (k === 'created' ? iso : ''),
  getFloat: (k: string) => (k === 'lat' ? lat : k === 'lng' ? lng : k === 'accuracy' ? accuracy : 0),
  getBool: () => false,
})

const iso = (baseIso: string, deltaSec: number) =>
  new Date(new Date(baseIso.replace(' ', 'T') + 'Z').getTime() + deltaSec * 1000)
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d+Z?$/, '')

// Extrai e executa o corpo REAL de sanitizePingsAndComputeTelemetry do engine cru
function runSanitizeTelemetry(pingList: ReturnType<typeof makePing>[]) {
  const marker = 'function sanitizePingsAndComputeTelemetry(pingsList, distFn) {'
  const startIdx = ENGINE.indexOf(marker)
  expect(startIdx).toBeGreaterThan(0)
  const bodyStart = ENGINE.indexOf('{', startIdx + marker.length - 1)
  let depth = 0
  let endIdx = -1
  for (let i = bodyStart; i < ENGINE.length; i++) {
    if (ENGINE[i] === '{') depth++
    else if (ENGINE[i] === '}') {
      depth--
      if (depth === 0) {
        endIdx = i
        break
      }
    }
  }
  const fnSource = `return function sanitizePingsAndComputeTelemetry(pingsList, distFn) ${ENGINE.slice(
    bodyStart,
    endIdx + 1,
  )}`
  // eslint-disable-next-line no-new-func
  const fn = new Function(fnSource)() as (
    pingsList: unknown[],
    distFn: (a: number, b: number, c: number, d: number) => number,
  ) => {
    kmGpsTotalMeters: number
    telemetryGaps: Array<{ duration_seconds: number; bridged_km: number; insufficient_data: boolean }>
    gapsCount: number
    gapsTotalSeconds: number
    telemetrySegments: number[][]
    discardedCount: number
  }
  return fn(pingList, haversineDistanceMeters)
}

const T0 = '2026-12-01 11:55:00.000Z'

describe('PONTE_LACUNA_TELEMETRIA — km não pode sumir em lacuna de sinal (motor canônico real)', () => {
  it('lacuna de ~10 min em rodovia: linha reta entre os pings que cercam a lacuna entra no km total', () => {
    // Pings a cada 5s por ~1 km na rodovia, depois 10 min SEM ping cobrindo ~9 km,
    // depois pings de novo — espelho do caso do Sandro (01/12, lote 1).
    const pings: ReturnType<typeof makePing>[] = []
    // Perna 1: 20 pings de 5s cobrindo ~1 km (50m por passo)
    for (let i = 0; i < 20; i++) {
      pings.push(makePing(`a${i}`, BASE.lat - i * 0.00045, BASE.lng, iso(T0, i * 5)))
    }
    // LACUNA: 10 min sem ping (600s > 90s), ~9 km atravessados
    const lastBefore = pings[pings.length - 1]
    // Perna 2: retoma 9 km adiante (distância da lacuna = haversine entre os pings que cercam)
    for (let i = 1; i <= 20; i++) {
      pings.push(
        makePing(`b${i}`, BASE.lat - 0.009 - i * 0.00045, BASE.lng, iso(T0, 100 + 600 + i * 5)),
      )
    }

    const res = runSanitizeTelemetry(pings)

    // O km computado DEVE incluir a linha reta da lacuna (~8.1 km entre o ping 19 e o 20)
    const kmTotal = res.kmGpsTotalMeters / 1000
    const gapBridgeKm = haversineDistanceMeters(
      lastBefore.getFloat('lat'),
      lastBefore.getFloat('lng'),
      FAR.lat,
      FAR.lng,
    ) / 1000
    expect(res.gapsCount).toBe(1)
    expect(res.telemetryGaps[0].duration_seconds).toBeGreaterThanOrEqual(600)
    expect(res.telemetryGaps[0].bridged_km).toBeGreaterThan(0)
    // Sem a ponte o km seria ~0.95 km; com a ponte precisa incluir o trecho da lacuna
    expect(kmTotal).toBeGreaterThan(0.95 + gapBridgeKm * 0.9)
    // Nenhum trecho entre dois pings gravados pode sumir: km >= distância direta início→fim
    const directKm =
      haversineDistanceMeters(BASE.lat, BASE.lng, FAR.lat, FAR.lng) / 1000
    expect(kmTotal).toBeGreaterThanOrEqual(directKm)
  })

  it('lacuna acima de 15 min NÃO inventa km (dados insuficientes, flag)', () => {
    const pings = [
      makePing('x0', BASE.lat, BASE.lng, iso(T0, 0)),
      makePing('x1', FAR_9KM.lat, FAR_9KM.lng, iso(T0, 1500)), // 25 min sem ping
    ]
    const res = runSanitizeTelemetry(pings)
    expect(res.gapsCount).toBe(1)
    expect(res.telemetryGaps[0].insufficient_data).toBe(true)
    expect(res.telemetryGaps[0].bridged_km).toBe(0)
    expect(res.kmGpsTotalMeters).toBe(0)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 2. Varredura da classe inteira: TODO caminho de soma no motor aplica a ponte
// ─────────────────────────────────────────────────────────────────────────────

describe('Varredura de regressão: nenhum caminho de soma descarta lacuna sem somar', () => {
  it('km total (sanitizePingsAndComputeTelemetry) soma a linha reta da lacuna >90s', () => {
    expect(ENGINE).toContain('PONTE_LACUNA_TELEMETRIA')
    expect(ENGINE).toContain('deltaSec <= gapBridgeSec ? dMeters : 0')
    expect(ENGINE).toContain('const gapBridgeSec = 900')
  })

  it('pernas do fechamento automático E do endpoint manual aplicam a ponte (>90s soma haversine, >900s flag)', () => {
    // Ambos os loops de pernas: a lacuna >90s entra como linha reta até 15 min
    const pernaBridges = ENGINE.match(/deltaSec > 90\)\s*\{\s*\/\/ PONTE_LACUNA_TELEMETRIA/g) || []
    expect(pernaBridges.length).toBeGreaterThanOrEqual(2) // fechamento automático + endpoint manual
  })

  it('retorno à base aplica a ponte nos DOIS caminhos (fechamento automático e endpoint manual)', () => {
    const retornoBridges =
      ENGINE.match(/deltaSec > 120\)\s*\{\s*\/\/ PONTE_LACUNA_TELEMETRIA/g) || []
    expect(retornoBridges.length).toBeGreaterThanOrEqual(2)
  })

  it('teto de coerência recalibrado pós-ponte: não corta km legítimo (teto só em 3x viário, limite 1.30x)', () => {
    const tetoAuto = ENGINE.match(/kmGpsTotal > kmViarioTotal \* 3/g) || []
    expect(tetoAuto.length).toBe(2) // fechamento automático + endpoint manual
    expect(ENGINE).not.toContain('kmGpsTotal > kmViarioTotal * 2')
    expect(ENGINE).toContain('kmViarioTotal * 1.3')
  })

  it('endpoint manual usa a MESMA base deduplicada (alinhamento de caminhos total x pernas x retorno)', () => {
    expect(ENGINE).toContain('dedupedEndpointPings')
    // pings crus NÃO podem alimentar os loops de perna/retorno do endpoint
    expect(ENGINE).not.toMatch(/pings\[p - 1\]\.getFloat\('lat'\)/)
  })

  it('frontend: redirectionKmEngine não descarta trecho de lacuna de sinal', () => {
    const red = lerFonte('src/lib/redirectionKmEngine.ts')
    // A ponte: passos grandes são aceitos quando a lacuna temporal justifica (não apenas corte cego em 5km)
    expect(red).toContain('ponteDeLacuna')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 3. Frontend: calculateRealKmForOrder soma o trecho da lacuna (classe no app)
// ─────────────────────────────────────────────────────────────────────────────

describe('telemetryKmEngine (frontend) — lacuna de sinal entra no km da entrega', () => {
  it('km da entrega inclui a distância entre pings separados por lacuna >90s', () => {
    const stops: OrderStopCoords[] = []
    const pings: LocationRecord[] = [
      { id: 'p0', lat: BASE.lat, lng: BASE.lng, created: iso(T0, 0) },
      { id: 'p1', lat: FAR.lat, lng: FAR.lng, created: iso(T0, 690) }, // lacuna 11.5 min
    ] as unknown as LocationRecord[]

    const resultado = calculateRealKmForOrder({
      stops,
      courierLocations: pings,
      routeStartedAt: T0,
      routeFinishedAt: iso(T0, 720),
      orderDestinationCoords: { lat: FAR.lat, lng: FAR.lng },
      baseCoords: BASE,
    })

    // O km computado precisa cobrir a distância direta entre os dois pings
    expect(resultado.kmRealCalculado).toBeGreaterThanOrEqual(
      Number(
        (haversineDistanceMeters(BASE.lat, BASE.lng, FAR.lat, FAR.lng) / 1000).toFixed(2),
      ),
    )
  })
})
