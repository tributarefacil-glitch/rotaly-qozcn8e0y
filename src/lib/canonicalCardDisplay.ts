/**
 * Helpers canônicos de exibição do card da Conta Corrente (CourierFuelSummaryCard).
 *
 * REGRA (BUG 3): o card NUNCA soma km por conta própria. Quando a conta
 * canônica (getCanonicalCourierBalance / fuelAccountService) já expõe os
 * campos oficiais de pagamento (km_pagamento / combustivel_pagamento), o card
 * consome esses valores — os mesmos do rodapé do modal de histórico.
 */

export interface CanonicalPaymentFields {
  km_pagamento?: number
  combustivel_pagamento?: number
}

export interface CanonicalCardAccount {
  totalRouteKm?: number
  km_pagamento?: number
  combustivel_pagamento?: number
}

/**
 * Extrai os valores canônicos de pagamento da conta unificada.
 * `hasCanonicalPayment` só vira true quando o backend realmente entregou
 * um dos campos — evita exibir 0,0 km fabricado na tela.
 */
export function getCanonicalCardPaymentFields(account: CanonicalPaymentFields | null | undefined): {
  kmPagamento: number
  combustivelPagamento: number
  hasCanonicalPayment: boolean
} {
  const kmPagamento = Number(account?.km_pagamento ?? 0)
  const combustivelPagamento = Number(account?.combustivel_pagamento ?? 0)
  const hasCanonicalPayment = kmPagamento > 0 || combustivelPagamento > 0
  return { kmPagamento, combustivelPagamento, hasCanonicalPayment }
}

/**
 * KM oficial exibido no card: prioriza o total do motor do período; se vier
 * zerado (janela sem entregas no motor local), cai para o total de rota da
 * conta canônica e, por último, para o km_pagamento canônico. Nunca inventa
 * valor: sem nenhuma fonte, retorna 0.
 */
export function resolveCardOfficialKm(
  metricsTotalOfficialKm: number | undefined,
  account: CanonicalCardAccount | null | undefined,
): number {
  const m = Number(metricsTotalOfficialKm ?? 0)
  if (m > 0) return m
  const routeKm = Number(account?.totalRouteKm ?? 0)
  if (routeKm > 0) return routeKm
  return Number(account?.km_pagamento ?? 0)
}
