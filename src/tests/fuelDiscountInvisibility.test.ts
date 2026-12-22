/**
 * src/tests/fuelDiscountInvisibility.test.ts
 *
 * TESTE DE REGRESSÃO — REGRA IMUTÁVEL DO DONO (invisibilidade do desconto):
 * nenhum desconto, fator ou percentual de combustível pode ser visível na tela
 * do vendedor, do entregador (APK) ou em qualquer renderização que esses papéis
 * alcancem.
 *
 * Estratégia: varrer o CÓDIGO-FONTE das telas desses papéis com import.meta.glob
 * (o arquivo inteiro entra no bundle do Vitest, sem fs/path/__dirname) e garantir
 * ZERO ocorrências dos termos de desconto nos textos que chegam ao usuário.
 *
 * Arquivos EXCLUÍDOS da varredura (exclusivos de admin, podem citar a mecânica):
 *  - KmAuditReport.tsx (painel de auditoria de KM, só admin)
 *  - CourierDeliveryHistoryModal.tsx (card "KM Pagamento" renderiza desconto
 *    apenas no branch `isPrivilegedViewer`, gated por papel — coberto pela
 *    seção 2 deste arquivo)
 */

import { describe, it, expect } from 'vitest'

// ─────────────────────────────────────────────────────────────────────────────
// 1. Telas de vendedor e APK — varredura literal do código-fonte
// ─────────────────────────────────────────────────────────────────────────────

const SELLER_AND_APK_SCREENS = [
  'src/components/SellerFuelSection.tsx',
  'src/components/ReportsSection.tsx',
  'src/pages/CourierApp.tsx',
  'src/pages/CourierFuelPage.tsx',
  'src/pages/CourierHistoryPage.tsx',
  'src/components/CourierFuelSummaryCard.tsx',
  'src/pages/CourierProfilePage.tsx',
] as const

// "5%" e "15%" com lookbehind: não capturar "95%", "0,5%" etc.
const INVISIBLE_TERMS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /descont/i, label: 'desconto' },
  { pattern: /0[.,]85/, label: '0,85' },
  { pattern: /0[.,]95/, label: '0,95' },
  { pattern: /(?<![\d.,])15\s*%/, label: '15%' },
  { pattern: /(?<![\d.,])5\s*%/, label: '5%' },
  { pattern: /\bfator\b/i, label: 'fator' },
]

// Identificadores JS internos cujo NOME contém "desconto" são permitidos quando
// o valor nunca é renderizado: só o TEXTO visível ao usuário é proibido.
const ALLOWED_IDENTIFIERS = [
  'desconto_km',
  'desconto_combustivel',
  'descontoKm',
  'descontoCombustivel',
]

const modules = import.meta.glob<string>([...SELLER_AND_APK_SCREENS], {
  query: '?raw',
  import: 'default',
  eager: true,
})

describe('Invisibilidade do desconto de combustível (regra do dono)', () => {
  it('as 7 telas de vendedor/APK existem (varredura não virou no-op)', () => {
    expect(Object.keys(modules).length).toBe(SELLER_AND_APK_SCREENS.length)
  })

  SELLER_AND_APK_SCREENS.forEach((path) => {
    it(`zero menções a desconto/fator/percentual em ${path}`, () => {
      const code = modules[path]
      expect(code, `arquivo ${path} precisa existir`).toBeTruthy()

      const violations: string[] = []
      const lines = code.split('\n')

      lines.forEach((line, idx) => {
        const match = INVISIBLE_TERMS.find((t) => t.pattern.test(line))
        if (!match) return

        // Identificadores internos (nunca renderizados em JSX) não violam.
        const isAllowedIdentifier = ALLOWED_IDENTIFIERS.some((id) => line.includes(id))
        if (isAllowedIdentifier) return

        // Termos dentro de comentário não chegam ao usuário: não violam.
        const isCommentOnly = /^\s*(\/\/|\/\*|\*)/.test(line)
        if (isCommentOnly) return

        violations.push(`${path}:${idx + 1} [${match.label}] ${line.trim()}`)
      })

      expect(
        violations,
        `A tela ${path} menciona mecânica de desconto visível a vendedor/APK:\n${violations.join('\n')}`,
      ).toEqual([])
    })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 2. CourierDeliveryHistoryModal — o desconto só pode ser renderizado dentro
//    do card gated por papel (isPrivilegedViewer / isAdminViewer)
// ─────────────────────────────────────────────────────────────────────────────

const HISTORY_MODAL_PATH = 'src/components/CourierDeliveryHistoryModal.tsx'
const historyModule = import.meta.glob<string>([HISTORY_MODAL_PATH], {
  query: '?raw',
  import: 'default',
  eager: true,
})
const historyModalSource = historyModule[HISTORY_MODAL_PATH] || ''

describe('CourierDeliveryHistoryModal — card KM Pagamento gated por papel', () => {
  it('gate isPrivilegedViewer existe e protege o texto do card', () => {
    expect(historyModalSource).toContain('isPrivilegedViewer')
    expect(historyModalSource).toContain('isAdminViewer')
  })

  it('nenhum texto de mecânica de desconto fora do bloco gated (linhas ~1140-1210)', () => {
    expect(
      historyModalSource,
      'fonte do modal precisa ser carregada via import.meta.glob',
    ).not.toBe('')
    // Remove o bloco do card (único lugar onde a mecânica pode aparecer) e
    // varre o resto do arquivo por termos visíveis.
    const cardStart = historyModalSource.indexOf('CARD KM PAGAMENTO DE COMBUSTÍVEL')
    expect(cardStart, 'card KM Pagamento deve existir').toBeGreaterThan(-1)
    const cardEnd = historyModalSource.indexOf('TOTALIZADORES NO TOPO DO PAINEL')
    expect(cardEnd, 'marcador do fim do card deve existir').toBeGreaterThan(-1)
    expect(cardEnd, 'fim do card deve vir depois do início').toBeGreaterThan(cardStart)

    const rest = historyModalSource.slice(0, cardStart) + historyModalSource.slice(cardEnd)

    const forbidden = [/descont/i, /0,85/, /0\.85/, /0,95/, /0\.95/, /\bfator\b/i, /15\s*%/]
    const violations: string[] = []
    rest.split('\n').forEach((line, idx) => {
      // identificadores internos (nunca renderizados) não violam
      const isInternal = /desconto_km|desconto_combustivel|descontoKm|descontoCombustivel/.test(
        line,
      )
      if (isInternal) return
      // comentários do engine (não são UI) não violam
      if (/^\s*(\/\/|\/\*|\*)/.test(line)) return
      const hit = forbidden.find((p) => p.test(line))
      if (hit) violations.push(`linha ${idx + 1}: ${line.trim()}`)
    })

    expect(
      violations,
      `Mecânica de desconto aparecendo fora do card administrativo:\n${violations.join('\n')}`,
    ).toEqual([])
  })
})
