/**
 * Teste de regressão do PLUG da auditoria de pin na liberação de lote
 * (RouteOptimizerModal — handleApplyDistribution), caso Roberta (01/12).
 *
 * Regra do dono: "NENHUM CLIENTE PODE IR PARA ROTA COM QUALQUER TIPO DE ERRO".
 * A guarda da lib pinAudit (2,5x / piso 800 m) deve rodar ANTES de qualquer
 * gravação de rota, exibir alerta obrigatório (nunca silêncio) e liberar só com
 * confirmação explícita. Lote sem suspeito libera direto, sem atrito.
 *
 * A validação numérica do critério (caso Roberta executado de verdade) vive em
 * src/lib/pinAudit.test.ts — aqui garantimos que o PLUG chama a lib e assina
 * todos os pontos exigidos. Leitura de fonte via import.meta.glob '?raw'
 * (padrão do projeto; nunca fs/path/__dirname).
 */
import { describe, expect, it } from 'vitest'

const fontes = import.meta.glob('/src/**/*.{ts,tsx}', {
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

const MODAL = lerFonte('RouteOptimizerModal.tsx')

describe('plug pinAudit na liberação de lote (RouteOptimizerModal)', () => {
  it('handleApplyDistribution usa a lib pinAudit (auditoria por pernas do lote)', () => {
    expect(MODAL).toContain('auditPinsForStops(')
    expect(MODAL).toContain("from '@/lib/pinAudit'")
    // origem da primeira perna = base de partida do plano (nunca inventada)
    expect(MODAL).toContain('plan.start_base')
    expect(MODAL).toContain('resolvedStartEntity')
    // km viário planejado da perna vem do solver
    expect(MODAL).toContain('step_distance_meters')
  })

  it('guarda fica LOGO APÓS a guarda de pin não calibrado (isSuspectPin) e antes de gravar rota', () => {
    const guardIdx = MODAL.indexOf('isSuspectPin(resolvedLat, resolvedLng, notes)')
    const pinAuditIdx = MODAL.indexOf('AUDITORIA DE PIN NA LIBERAÇÃO DO LOTE')
    expect(guardIdx).toBeGreaterThan(0)
    expect(pinAuditIdx).toBeGreaterThan(guardIdx)
    // nenhum código que grava rota entre as duas guardas (a nova é a próxima trava)
    const between = MODAL.slice(guardIdx, pinAuditIdx)
    expect(between).not.toContain('deliveryService.updateOrder(')
  })

  it('com suspeito: alerta obrigatório com confirmação explícita (nunca silêncio)', () => {
    // bloqueia o fluxo antes de gravar, abre o AlertDialog e registra audit_trail
    expect(MODAL).toContain('setPinAuditAlertOpen(true)')
    expect(MODAL).toContain("action: 'suspect_pin_detected'")
    // exibe cliente, km planejado vs linha reta no alerta
    expect(MODAL).toContain('KM viário planejado:')
    expect(MODAL).toContain('linha reta')
    // libera SOMENTE pelo botão de confirmação explícita
    expect(MODAL).toContain('Liberar Mesmo Assim (assumo o risco)')
    expect(MODAL).toContain('handleApplyDistribution(ctx?.releaseDirectly ?? false)')
  })

  it('sem suspeito: nenhum alerta é aberto (liberação direta, sem atrito)', () => {
    // a guarda só abre o alerta quando hasSuspect — o fluxo sem suspeito passa direto
    expect(MODAL).toContain('if (allFindings.length > 0)')
    // nenhum toast/alerta incondicional de pin no caminho feliz
    expect(MODAL).not.toContain("toast.info('Pin")
  })

  it('REGRESSÃO 0.0.636: clique em Liberar Mesmo Assim EXECUTA a liberação (não reabre o diálogo)', () => {
    // O botão de confirmação marca o flag de confirmação ANTES de chamar a liberação
    expect(MODAL).toContain('pinAuditConfirmedRef.current = true')
    expect(MODAL).toContain('void handleApplyDistribution(ctx?.releaseDirectly ?? false)')
    // A guarda na RE-ENTRADA (clique de confirmação) dá passagem: consome o flag e
    // NÃO re-audita (o handler re-auditando reabria o diálogo em loop = sistema parado)
    const flagIdx = MODAL.indexOf('if (pinAuditConfirmedRef.current) {')
    const guardMarkerIdx = MODAL.indexOf('AUDITORIA DE PIN NA LIBERAÇÃO DO LOTE')
    const elseAuditIdx = MODAL.indexOf('const allFindings: Array<SuspectPinFinding')
    // a auditoria (else) fica DEPOIS do comentário da guarda, que fica antes do if do flag
    expect(guardMarkerIdx).toBeGreaterThan(0)
    expect(flagIdx).toBeGreaterThan(guardMarkerIdx)
    expect(flagIdx).toBeGreaterThan(0)
    expect(elseAuditIdx).toBeGreaterThan(flagIdx)
    expect(elseAuditIdx).toBeGreaterThan(MODAL.indexOf('pinAuditConfirmedRef.current = false'))
    // o flag é consumido na re-entrada e a auditoria só roda no else (primeira passagem)
    const consumeToAudit = MODAL.slice(
      MODAL.indexOf('pinAuditConfirmedRef.current = false'),
      elseAuditIdx,
    )
    expect(consumeToAudit).toContain('} else {')
    // flag declarado como ref (sobrevive ao clique dentro do handler async)
    expect(MODAL).toContain('const pinAuditConfirmedRef = useRef(false)')
    // erro na liberação confirmada é registrado, nunca engolido em silêncio
    expect(MODAL).toContain('Falha ao liberar lote (pin suspeito confirmado)')
  })

  it('REGRESSÃO 0.0.636: Voltar e Corrigir Pin NÃO marca confirmação (volta sem liberar)', () => {
    const cancelIdx = MODAL.indexOf('Voltar e Corrigir Pin')
    const nextActionIdx = MODAL.indexOf('Liberar Mesmo Assim (assumo o risco)')
    expect(cancelIdx).toBeGreaterThan(0)
    expect(nextActionIdx).toBeGreaterThan(cancelIdx)
    // entre o cancelar e o confirmar não há marcação de flag nem chamada de liberação
    const between = MODAL.slice(cancelIdx, nextActionIdx)
    expect(between).not.toContain('pinAuditConfirmedRef.current = true')
    expect(between).not.toContain('handleApplyDistribution(')
    // cancelar apenas limpa o estado do alerta
    expect(between).toContain('setPinAuditAlertOpen(false)')
  })
})
