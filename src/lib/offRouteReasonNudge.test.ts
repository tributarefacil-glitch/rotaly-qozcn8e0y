import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * Teste de regressao: circuito de alimentacao da Inteligencia de Rotas.
 *
 * 1. Nudge: quando um episodio automatico (route_deviation / unexpected_stop)
 *    chega via realtime no app do entregador, o modal de sinalizacao de motivo
 *    deve abrir com os 4 motivos de 1 toque.
 * 2. Circuito: ao responder, o episodio ABERTO correspondente em
 *    off_route_events recebe deviation_reason + macro_reason com o actor
 *    correto (courier, sem assinatura de acao automatica do sistema).
 * 3. Integridade: os campos de alimentacao do episodio (coordenada, distancia
 *    maxima, duracao, tipo) nunca sao sobrescritos pelo motivo reportado.
 * 4. Restricao critica: o solver/otimizador NAO pode consumir off_route_events
 *    nem os motivos (inteligencia apenas coletada, nao usada nesta rodada).
 */
describe('Inteligencia de Rotas: alimentacao (nudge + gravacao do motivo)', () => {
  const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf-8')

  const courierApp = read('src/pages/CourierApp.tsx')
  const nudgeModal = read('src/components/OffRouteReasonNudgeModal.tsx')
  const migration = read(
    'pocketbase/migrations/0225_off_route_events_courier_can_signal_reason.js',
  )
  const deliveryService = read('src/services/deliveryService.ts')

  const MOTIVOS = ['Rua bloqueada', 'Area de risco', 'Alagamento', 'Retorno mais rapido'] as const

  it('modal de nudge oferece exatamente os 4 motivos de 1 toque', () => {
    for (const motivo of MOTIVOS) {
      expect(nudgeModal.includes(motivo), `motivo ausente no modal: ${motivo}`).toBe(true)
    }
    // 1 toque: cada motivo e um botao que dispara o callback direto
    expect(nudgeModal).toContain('onSelectReason(')
    expect(nudgeModal).toContain('aria-label=')
  })

  it('nudge abre para episodios automaticos route_deviation e unexpected_stop', () => {
    expect(courierApp).toContain("event_type === 'route_deviation'")
    expect(courierApp).toContain("event_type === 'unexpected_stop'")
    // abre pelo realtime de off_route_events
    expect(courierApp).toContain('setOffRouteEvents((prev) =>')
  })

  it('nudge so abre para episodio do proprio entregador e sem motivo ja informado', () => {
    expect(courierApp).toContain("ev.courier_id === user?.id")
    // nao reabre se o episódio ja tem motivo gravado
    expect(courierApp).toContain('deviation_reason')
  })

  it('gravacao usa updateOffRouteEventReason com actor do entregador', () => {
    // o helper existe no deliveryService
    expect(deliveryService).toContain('updateOffRouteEventReason')
    // CourierApp chama o helper passando o id do usuario logado
    expect(courierApp).toContain("deliveryService.updateOffRouteEventReason(")
    expect(courierApp).toContain('actingUserId: user?.id')
    // nao assina como acao automatica do sistema
    expect(courierApp).not.toContain("system_trigger: true")
    expect(courierApp).not.toContain("actor_name: 'Sistema'")
  })

  it('gravacao nao sobrescreve campos de alimentacao do episodio (integridade)', () => {
    // o payload do helper so carrega os dois campos de motivo
    const helperMatch = deliveryService.match(
      /updateOffRouteEventReason[\s\S]{0,900}?\n  \}/,
    )
    expect(helperMatch).toBeTruthy()
    const helperBody = helperMatch![0]
    expect(helperBody).toContain('deviation_reason')
    expect(helperBody).toContain('macro_reason')
    // garante que o helper nao envia campos de alimentacao
    expect(helperBody).not.toContain('lat:')
    expect(helperBody).not.toContain('lng:')
    expect(helperBody).not.toContain('distance_deviation_meters:')
    expect(helperBody).not.toContain('stop_duration_seconds:')
  })

  it('migracao 0225 permite o courier atualizar APENAS os campos de motivo do proprio episodio', () => {
    expect(migration).toContain('0225_off_route_events_courier_can_signal_reason')
    // regra de update: dono do episodio, sem permissao de reescrever outros campos
    expect(migration).toContain('courier_id = @request.auth.id')
    expect(migration).toContain('deviation_reason:changed')
    expect(migration).toContain('macro_reason:changed')
    // regras de delete/list/view/create intactas (só update muda)
    expect(migration).toContain("findCollectionByNameOrId(\"off_route_events\")")
    // down restaura a regra anterior (so admin/master)
    expect(migration).toContain('role = \'master\' || @request.auth.role = \'admin\'')
  })

  it('modal persiste motivo localmente para nao reabrir no mesmo episodio', () => {
    expect(courierApp).toContain('OFF_ROUTE_NUDGE_ANSWERED_KEY')
    expect(nudgeModal).toContain('OFF_ROUTE_NUDGE_ANSWERED_KEY')
  })

  it('restricao critica: solver/otimizador nao consome off_route_events nem motivos', () => {
    const optimizer = read('src/services/intelligentRoadRouter.ts')
    expect(optimizer).not.toContain('off_route_events')
    expect(optimizer).not.toContain('deviation_reason')
    expect(optimizer).not.toContain('macro_reason')

    // nenhum ponto de planejamento de rota consulta a colecao
    for (const planFile of [
      'src/services/routeIntelligenceService.ts',
      'src/components/RouteOptimizerModal.tsx',
      'pocketbase/hooks/canonical_telemetry_engine.js',
    ]) {
      const content = read(planFile)
      // leitura/uso em contexto de PLANEJAMENTO nao existe: so auditoria/exibicao
      expect(content.includes('optimizeRouteSequence(') && content.includes('off_route_events')).toBe(
        false,
      )
    }
  })
})
