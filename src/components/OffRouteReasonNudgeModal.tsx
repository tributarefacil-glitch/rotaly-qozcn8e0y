import { AlertTriangle, Ban, CloudRain, Route, TimerReset } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

export type MacroReasonKey =
  | 'rua_bloqueada'
  | 'area_de_risco'
  | 'alagamento'
  | 'retorno_mais_rapido'

export const OFF_ROUTE_REASON_OPTIONS: Array<{
  key: MacroReasonKey
  label: string
  hint: string
}> = [
  { key: 'rua_bloqueada', label: 'Rua bloqueada', hint: 'Obstrução, obra ou via fechada' },
  { key: 'area_de_risco', label: 'Área de risco', hint: 'Região perigosa no trajeto' },
  { key: 'alagamento', label: 'Alagamento', hint: 'Enchente ou via alagada' },
  {
    key: 'retorno_mais_rapido',
    label: 'Retorno mais rápido',
    hint: 'O retorno na via é mais rápido',
  },
]

const REASON_ICONS: Record<MacroReasonKey, typeof Ban> = {
  rua_bloqueada: Ban,
  area_de_risco: AlertTriangle,
  alagamento: CloudRain,
  retorno_mais_rapido: TimerReset,
}

interface OffRouteReasonNudgeModalProps {
  open: boolean
  eventType?: string
  disabledReasonKeys?: Set<string>
  onSubmit: (reasonKey: MacroReasonKey, label: string) => void
  onDismiss: () => void
}

const EPISODE_LABELS: Record<string, string> = {
  route_deviation: 'desvio da rota',
  unexpected_stop: 'parada fora da rota',
}

/**
 * Nudge de sinalização (1 toque): oferecido quando um episódio automático de
 * desvio ou parada fora da rota abre em off_route_events. Apenas coleta o motivo
 * no episódio aberto — NÃO altera planejamento ou otimização de rotas.
 */
export function OffRouteReasonNudgeModal({
  open,
  eventType,
  disabledReasonKeys,
  onSubmit,
  onDismiss,
}: OffRouteReasonNudgeModalProps) {
  const episodeLabel = EPISODE_LABELS[eventType || ''] || 'evento fora da rota'

  return (
    <Dialog open={open}>
      <DialogContent className="sm:max-w-md bg-[#0D1633] border-[#1E2B58] text-slate-100 [&>button]:hidden">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base text-[#FF6B35]">
            <AlertTriangle className="h-5 w-5 shrink-0" />
            <span>Sinalize o motivo deste {episodeLabel}</span>
          </DialogTitle>
          <DialogDescription className="text-xs text-slate-300 leading-relaxed">
            Detectamos este episódio automaticamente pela sua telemetria. Toque em um motivo para
            ajudar a mapear as melhores práticas de rota — leva 1 toque.
          </DialogDescription>
        </DialogHeader>

        <div
          className="grid grid-cols-1 gap-2 py-1"
          role="group"
          aria-label="Motivos de ocorrência"
        >
          {OFF_ROUTE_REASON_OPTIONS.map((option) => {
            const Icon = REASON_ICONS[option.key]
            const disabled = disabledReasonKeys?.has(option.key) ?? false
            return (
              <Button
                key={option.key}
                type="button"
                variant="outline"
                disabled={disabled}
                onClick={() => onSubmit(option.key, option.label)}
                className="h-auto w-full justify-start gap-3 border-[#1E2B58] bg-[#0A1128] px-3 py-2.5 text-left hover:bg-[#12204A] hover:border-[#FF6B35]/50 disabled:opacity-50"
              >
                <Icon className="h-4 w-4 shrink-0 text-[#FF6B35]" aria-hidden="true" />
                <span className="flex flex-col items-start">
                  <span className="text-sm font-bold text-slate-100">{option.label}</span>
                  <span className="text-[11px] text-slate-400">
                    {disabled ? 'Já sinalizado hoje' : option.hint}
                  </span>
                </span>
              </Button>
            )
          })}
        </div>

        <div className="flex justify-end pt-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onDismiss}
            className="text-xs text-slate-400 hover:text-slate-200"
          >
            Agora não
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export default OffRouteReasonNudgeModal
