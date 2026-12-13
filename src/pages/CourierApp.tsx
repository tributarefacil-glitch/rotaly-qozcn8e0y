import React, { useState, useEffect, useMemo, useRef } from 'react'
import { haversineDistanceMeters } from '@/lib/geo'
import { reverseGeocodeCoordinates } from '@/lib/googleMaps'
import {
  MapPin,
  CheckCircle,
  Phone,
  Play,
  RotateCcw,
  CheckCircle2,
  Lock,
  Navigation,
  XCircle,
  Clock,
  Smartphone,
  HelpCircle,
  Sun,
  Radio,
  AlertTriangle,
  WifiOff,
  Database,
  Compass,
} from 'lucide-react'
import { Header } from '@/components/Header'
import { CourierBottomNav } from '@/components/CourierBottomNav'
import { DeliveryConfirmationModal } from '@/components/DeliveryConfirmationModal'
import { CancelDeliveryModal } from '@/components/CancelDeliveryModal'
import { CourierChatModal } from '@/components/CourierChatModal'
import { chatService } from '@/services/chatService'
import { MessageCircle } from 'lucide-react'
import { RedirectDeliveryModal } from '@/components/RedirectDeliveryModal'
import {
  CourierRedirectionTutorialModal,
  COURIER_REDIRECTION_TUTORIAL_KEY,
  COURIER_POINT_A_HINT_KEY,
} from '@/components/CourierRedirectionTutorialModal'
import { IPhoneGpsGuideModal } from '@/components/IPhoneGpsGuideModal'
import { NavigationAppChoiceModal } from '@/components/NavigationAppChoiceModal'
import {
  CourierBatteryGuideModal,
  BATTERY_OPTIMIZATION_ACK_KEY,
} from '@/components/CourierBatteryGuideModal'
import {
  CourierBackgroundPermissionModal,
  BACKGROUND_PERMISSION_ACK_KEY,
} from '@/components/CourierBackgroundPermissionModal'
import pb from '@/lib/pocketbase/client'
import { getUserGeolocation } from '@/components/BaseAddressAutocomplete'
import { deliveryService } from '@/services/deliveryService'
import { offlineTelemetryBuffer } from '@/services/offlineTelemetryBuffer'
import { offlineRouteStorage } from '@/services/offlineRouteStorage'
import { syncAndValidateRouteCache } from '@/lib/activeRouteHelper'
import { OFF_ROUTE_NUDGE_ANSWERED_KEY } from '@/components/OffRouteReasonNudgeModal'
import { buildCourierCustomerMessage, openCustomerWhatsApp } from '@/lib/whatsappTracking'
import { nativeGpsBridge } from '@/services/nativeGpsBridge'
import { useAuth } from '@/contexts/AuthContext'
import { useRealtime } from '@/hooks/use-realtime'
import { APP_VERSION_LABEL } from '@/lib/version'
import type { OrderRecord } from '@/types/delivery'
import {
  notifyCourierNewDelivery,
  playOffRouteWarningSound,
  playLongPresenceAlarm,
  stopLongPresenceAlarm,
  sendBrowserPushNotification,
} from '@/lib/notificationSound'
import { ForcedPresenceAlert, ForcedPresenceReason } from '@/components/ForcedPresenceAlert'
import { shouldDisplayToast } from '@/lib/notificationDedupe'
import { safeSetLocalStorage, safeSetItem } from '@/lib/safeStorage'
import type { NotificationRecord } from '@/types/delivery'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Camera, Gauge } from 'lucide-react'
import {
  OffRouteReasonNudgeModal,
  type MacroReasonKey,
} from '@/components/OffRouteReasonNudgeModal'
import { toast } from 'sonner'
import type {
  FuelAdvanceRecord,
  LocationRecord,
  OffRouteEventRecord,
  AppSettingsRecord,
} from '@/types/delivery'

export default function CourierApp() {
  const { user } = useAuth()
  const [orders, setOrders] = useState<OrderRecord[]>([])
  const [advances, setAdvances] = useState<FuelAdvanceRecord[]>([])
  const [locations, setLocations] = useState<LocationRecord[]>([])
  const [offRouteEvents, setOffRouteEvents] = useState<OffRouteEventRecord[]>([])
  const [settings, setSettings] = useState<AppSettingsRecord | null>(null)

  // Modais de ação
  const [selectedOrderForConfirmation, setSelectedOrderForConfirmation] =
    useState<OrderRecord | null>(null)
  const [isConfirmModalOpen, setIsConfirmModalOpen] = useState(false)
  const [selectedOrderForCancel, setSelectedOrderForCancel] = useState<OrderRecord | null>(null)
  const [isCancelModalOpen, setIsCancelModalOpen] = useState(false)
  const [selectedOrderForRedirect, setSelectedOrderForRedirect] = useState<OrderRecord | null>(null)
  const [isRedirectModalOpen, setIsRedirectModalOpen] = useState(false)
  const [isChatModalOpen, setIsChatModalOpen] = useState(false)
  const [unreadChatCount, setUnreadChatCount] = useState(0)
  const [isTutorialModalOpen, setIsTutorialModalOpen] = useState(false)
  const [isStartRouteModalOpen, setIsStartRouteModalOpen] = useState(false)
  const [isFinishRouteModalOpen, setIsFinishRouteModalOpen] = useState(false)
  const [isNavigationChoiceOpen, setIsNavigationChoiceOpen] = useState(false)
  const [navigationTarget, setNavigationTarget] = useState<{
    name?: string
    address?: string
    lat?: number
    lng?: number
    currentStopName?: string
    currentStopAddress?: string
    waypoints?: Array<{
      lat?: number | string | null
      lng?: number | string | null
      address?: string | null
      label?: string | null
    }>
    totalRemainingStops?: number
    currentWindowStopCount?: number
  } | null>(null)
  // Estado de envio das macros de ocorrência de 1 clique (Item O)
  const [isSubmittingMacro, setIsSubmittingMacro] = useState<string | null>(null)

  // Nudge de sinalização de motivo (Inteligência de Rotas — apenas alimentação)
  const [nudgeEvent, setNudgeEvent] = useState<OffRouteEventRecord | null>(null)
  const [isSubmittingNudge, setIsSubmittingNudge] = useState(false)

  // Disparo de macro de ocorrência de 1 clique (sem emojis, 4 motivos canônicos)
  const handleSendMacroOccurrence = async (
    type: 'rua_bloqueada' | 'area_de_risco' | 'alagamento' | 'retorno_mais_rapido',
    label: string,
  ) => {
    if (!user?.id) {
      toast.error('Entregador não identificado.')
      return
    }
    const currentBatchKey =
      currentRouteOrders[0]?.route_batch_key ||
      orders[0]?.route_batch_key ||
      `batch_${user.id}_${new Date().toISOString().slice(0, 10)}`

    setIsSubmittingMacro(type)
    try {
      let lat = -22.6977499
      let lng = -43.2936013
      try {
        const coords = await getUserGeolocation()
        if (coords?.lat && coords?.lng) {
          lat = coords.lat
          lng = coords.lng
        }
      } catch {
        /* intentionally ignored */
      }

      const nowIso = new Date().toISOString()
      const firstOrderId = currentRouteOrders[0]?.id || orders[0]?.id || null

      // Gravar na coleção off_route_events vinculando ao route_batch_key
      // Schema off_route_events: courier_id, order_id (opcional relation), event_type (select),
      // lat (number obrigatório), lng (number obrigatório), address, notes, deviation_reason
      const offRoutePayload: Record<string, any> = {
        courier_id: user.id,
        event_type: type,
        lat,
        lng,
        deviation_reason: type,
        address: `Macro 1 clique: ${label} [lote: ${currentBatchKey}]`,
        notes: `Sinalização do entregador: ${label} vinculada ao lote ${currentBatchKey}`,
      }
      if (firstOrderId) {
        offRoutePayload.order_id = firstOrderId
      }

      await pb.collection('off_route_events').create(offRoutePayload)

      // Se o motivo for "RETORNO MAIS RÁPIDO", propagar deviation_reason para o pedido/lote
      // e marcar courier_reported_shortcut na route_leg_analysis e route_batch_telemetry
      if (type === 'retorno_mais_rapido') {
        try {
          if (firstOrderId) {
            await pb.collection('orders').update(firstOrderId, {
              deviation_reason: 'retorno_mais_rapido',
            })
          }
        } catch (errOrderDev) {
          console.warn('[CourierApp] Aviso ao atualizar deviation_reason do pedido:', errOrderDev)
        }

        try {
          if (currentBatchKey) {
            const telemetryRecords = await pb.collection('route_batch_telemetry').getList(1, 1, {
              filter: `route_batch_key = '${currentBatchKey}'`,
            })
            if (telemetryRecords.items.length > 0) {
              const bRec = telemetryRecords.items[0]
              const currentReasons = (bRec as any).deviation_reasons || {}
              if (firstOrderId) {
                currentReasons[firstOrderId] = 'retorno_mais_rapido'
              }
              currentReasons.macro_shortcut = true
              await pb.collection('route_batch_telemetry').update(bRec.id, {
                deviation_reasons: currentReasons,
              })
            }
          }
        } catch (errBatchDev) {
          console.warn('[CourierApp] Aviso ao atualizar batch_telemetry:', errBatchDev)
        }

        try {
          if (currentBatchKey) {
            const legRecords = await pb.collection('route_leg_analysis').getList(1, 20, {
              filter: `route_batch_key = '${currentBatchKey}'`,
            })
            for (const leg of legRecords.items) {
              await pb.collection('route_leg_analysis').update(leg.id, {
                deviation_reason: 'retorno_mais_rapido',
                courier_reported_shortcut: true,
                is_better_route: true,
                analysis_status: 'candidate_better',
              })
            }
          }
        } catch (errLegDev) {
          console.warn('[CourierApp] Aviso ao promover route_leg_analysis:', errLegDev)
        }
      }

      // Gravar no audit_trail para trilha transparente
      try {
        await pb.collection('audit_trail').create({
          user_id: user.id,
          collection: 'off_route_events',
          record_id: firstOrderId || user.id,
          courier_id: user.id,
          action: 'ocorrencia_macro_entregador',
          field: 'event_type',
          old_value: '',
          new_value: label,
          timestamp: nowIso,
          metadata: {
            system_trigger: false,
            actor_name: user.name || user.email || 'Entregador',
            route_batch_key: currentBatchKey,
            macro_type: type,
            deviation_reason: type,
            courier_reported_shortcut: type === 'retorno_mais_rapido',
            lat,
            lng,
          },
        })
      } catch {
        /* intentionally ignored */
      }

      toast.success(`Ocorrência "${label}" registrada com sucesso.`, {
        description: 'Sua sinalização foi gravada para a triagem e auditoria do trajeto.',
        duration: 5000,
      })
    } catch (err: any) {
      console.warn('[CourierApp] Erro ao registrar macro:', err)
      toast.error('Falha ao registrar ocorrência. Tente novamente.')
    } finally {
      setIsSubmittingMacro(null)
    }
  }

  // Alerta com Presença Forçada em Tela Cheia Vermelha (Bloco 1)
  const [forcedAlertOpen, setForcedAlertOpen] = useState(false)
  const [forcedAlertReason, setForcedAlertReason] = useState<ForcedPresenceReason>('off_route')
  const [forcedAlertDetails, setForcedAlertDetails] = useState<{
    distanceMeters?: number
    durationMinutes?: number
    trackingCode?: string
    timeAtBase?: string
    openRouteDuration?: string
  }>({})
  const alarmControllerRef = useRef<{ stop: () => void } | null>(null)

  const stopActiveAlarm = () => {
    if (alarmControllerRef.current) {
      alarmControllerRef.current.stop()
      alarmControllerRef.current = null
    }
    stopLongPresenceAlarm()
  }

  const triggerForcedAlert = (
    reason: ForcedPresenceReason,
    details?: {
      distanceMeters?: number
      durationMinutes?: number
      trackingCode?: string
      timeAtBase?: string
      openRouteDuration?: string
    },
  ) => {
    setForcedAlertReason(reason)
    setForcedAlertDetails(details || {})
    setForcedAlertOpen(true)
    // Iniciar alarme longo de ~30s
    stopActiveAlarm()
    alarmControllerRef.current = playLongPresenceAlarm(30)
  }

  const handleAcknowledgeForcedAlert = async () => {
    stopActiveAlarm()
    setForcedAlertOpen(false)
    // Registrar em audit_trail que o entregador foi alertado e reagiu
    try {
      if (user?.id) {
        await deliveryService.logAuditTrail({
          user_id: user.id,
          actor_name: user.name || user.email || 'Entregador',
          action: 'forced_presence_acknowledged',
          collection: 'users',
          record_id: user.id,
          field: 'status',
          metadata: {
            reason: forcedAlertReason,
            details: forcedAlertDetails,
            acknowledged_at: new Date().toISOString(),
          },
        })
      }
    } catch (err) {
      console.warn('Erro ao registrar ciência em audit_trail:', err)
    }
  }

  // Status de GPS e rede em tempo real com distinção de motivo
  const [gpsStatus, setGpsStatus] = useState<'active' | 'disabled' | 'offline'>('active')
  const [gpsFailureDetail, setGpsFailureDetail] = useState<
    | 'none'
    | 'permission_denied'
    | 'background_permission_missing'
    | 'weak_signal'
    | 'position_unavailable'
    | 'unsupported'
  >('none')
  const [hasBackgroundPermission, setHasBackgroundPermission] = useState<boolean>(true)
  const [isBackgroundPermissionModalOpen, setIsBackgroundPermissionModalOpen] = useState(false)
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  )
  const [isServingFromOfflineCache, setIsServingFromOfflineCache] = useState(false)
  const [offlineCacheSavedAt, setOfflineCacheSavedAt] = useState<number | null>(null)
  const [pendingBufferedPoints, setPendingBufferedPoints] = useState<number>(0)
  const [isFlushingBuffer, setIsFlushingBuffer] = useState<boolean>(false)
  const [isIPhoneGuideOpen, setIsIPhoneGuideOpen] = useState(false)
  const [isBatteryGuideOpen, setIsBatteryGuideOpen] = useState(false)
  const [wakeLockSupported, setWakeLockSupported] = useState<boolean>(true)
  const [isWakeLockActive, setIsWakeLockActive] = useState<boolean>(false)

  const [isGpsActive] = useState(true)

  const [isLoading, setIsLoading] = useState(true)
  const [isStartingRoute, setIsStartingRoute] = useState(false)
  const [isFinishingRoute, setIsFinishingRoute] = useState(false)
  const [isSubmittingPin, setIsSubmittingPin] = useState(false)

  const [resequenceFailureBanner, setResequenceFailureBanner] = useState<{
    message: string
    timestamp: string
  } | null>(null)
  const [currentCourierLocation, setCurrentCourierLocation] = useState<{
    lat: number
    lng: number
  } | null>(null)
  const [lastSuccessfulPingTimestamp, setLastSuccessfulPingTimestamp] = useState<number>(Date.now())
  const [minutesSinceLastPing, setMinutesSinceLastPing] = useState<number>(0)

  // Ref para controle de throttle/dedupe das chamadas de loadCourierOrders e loadFuelAndAccountData
  const lastLoadOrdersTimestampRef = useRef<number>(0)
  const isOrdersFetchingRef = useRef<boolean>(false)
  const lastLoadFuelTimestampRef = useRef<number>(0)
  const isFuelFetchingRef = useRef<boolean>(false)

  // Health check de permissão de GPS e segundo plano (Item K3)
  const checkBackgroundPermissionHealth = async (): Promise<boolean> => {
    if (!nativeGpsBridge.isNativeEnvironment()) {
      setHasBackgroundPermission(true)
      return true
    }
    try {
      const status = await nativeGpsBridge.getServiceStatus()
      if (!status.hasBackgroundPermission) {
        setHasBackgroundPermission(false)
        setGpsStatus('disabled')
        setGpsFailureDetail('background_permission_missing')
        return false
      }
      setHasBackgroundPermission(true)
      if (gpsFailureDetail === 'background_permission_missing') {
        setGpsStatus('active')
        setGpsFailureDetail('none')
      }
      return true
    } catch (err) {
      console.warn('Erro ao checar permissão de segundo plano:', err)
      return true
    }
  }

  // Carregar dados de conta corrente e configurações para manter paridade com o motor de combustível
  // CORREÇÃO 1: Usa getRecentLocationsForCourier (15 min, max 50 pings) para não baixar gigabytes de telemetria do dia
  const loadFuelAndAccountData = async (options?: { force?: boolean }) => {
    if (!user?.id) return
    const now = Date.now()
    if (!options?.force && isFuelFetchingRef.current) return
    if (!options?.force && now - lastLoadFuelTimestampRef.current < 5000) return

    try {
      isFuelFetchingRef.current = true
      lastLoadFuelTimestampRef.current = now

      const [userAdvances, appSettings, userLocations, userEvents] = await Promise.all([
        deliveryService.getFuelAdvances(`courier_id = '${user.id}'`, '-date,-created'),
        deliveryService.getSettings(),
        deliveryService.getRecentLocationsForCourier(user.id, 15),
        deliveryService.getOffRouteEvents(`courier_id = '${user.id}'`),
      ])
      setAdvances(userAdvances)
      setSettings(appSettings)
      setLocations(userLocations)
      setOffRouteEvents(userEvents)
    } catch (err) {
      console.warn('Erro ao carregar dados de telemetria e conta de combustível:', err)
    } finally {
      isFuelFetchingRef.current = false
    }
  }

  // Carrega apenas pedidos liberados pelo vendedor ("assigned" com route_released=true ou em rota)
  // Com suporte completo offline: salva no IndexedDB a cada sucesso e lê do cache local na ausência de rede
  const loadCourierOrders = async (options?: { force?: boolean }) => {
    const now = Date.now()
    if (!options?.force && isOrdersFetchingRef.current) return
    if (!options?.force && now - lastLoadOrdersTimestampRef.current < 3000) return

    if (!user?.id) {
      setOrders([])
      setIsLoading(false)
      return
    }

    try {
      isOrdersFetchingRef.current = true
      lastLoadOrdersTimestampRef.current = now

      // Se o navegador já está offline, tenta carregar direto do cache local (IndexedDB)
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        const cached = await offlineRouteStorage.getCachedRouteOrders(user.id)
        if (cached && cached.orders && cached.orders.length > 0) {
          setOrders(cached.orders)
          setIsServingFromOfflineCache(true)
          setOfflineCacheSavedAt(cached.savedAt)
          isOrdersFetchingRef.current = false
          setIsLoading(false)
          return
        }
      }

      // Regra: O cliente fica disponível após o vendedor otimizar e liberar a rota (Salvar & Liberar Rota)
      // Inclui tanto route_released=true quanto status assigned/in_transit/delivered
      // CORREÇÃO 2026-11-10: rota incompleta (mostrava 5 de 10 paradas).
      // O filtro trazia o histórico INTEIRO do entregador (494 pedidos já entregues),
      // e o teto de 500 da consulta cortava o lote do dia no meio.
      // Aqui a consulta é escopada na ROTA CORRENTE com `route_finished != true`:
      //  - pedidos ativos do lote de hoje (route_finished = false)
      //  - pedidos liberados que ainda não começaram (route_finished nulo)
      // Rotas antigas já encerradas saem fora — sem histórico, sem corte, sem rebaixar
      // histórico gigante a cada refresh (era a origem do consumo de 15 GB).
      const courierFilter = `courier_id = '${user.id}' && (route_released = true || status = 'assigned' || status = 'in_transit' || status = 'delivered' || status = 'address_error' || status = 'client_absent') && route_finished != true`
      const allOrders = await deliveryService.getOrders(
        courierFilter,
        '-created',
        'customer_id,courier_id,seller_id',
      )
      setOrders(allOrders)
      setIsServingFromOfflineCache(false)

      // Sincroniza e valida cache com o servidor (invalida se route_batch_key mudou)
      await syncAndValidateRouteCache(user.id, allOrders)
      setOfflineCacheSavedAt(Date.now())
    } catch (err) {
      console.warn('Falha na rede ao carregar pedidos, recorrendo ao cache offline IndexedDB:', err)
      // Fallback gracioso: ler do IndexedDB
      try {
        const cached = await offlineRouteStorage.getCachedRouteOrders(user.id)
        if (cached && cached.orders && cached.orders.length > 0) {
          setOrders(cached.orders)
          setIsServingFromOfflineCache(true)
          setOfflineCacheSavedAt(cached.savedAt)
          toast.info('Modo Offline: exibindo a rota salva no dispositivo.')
        } else {
          toast.error('Sem conexão e sem rota pré-carregada neste aparelho.')
        }
      } catch (cacheErr) {
        console.error('Erro ao ler cache offline de pedidos:', cacheErr)
      }
    } finally {
      isOrdersFetchingRef.current = false
      setIsLoading(false)
    }
  }

  useEffect(() => {
    loadCourierOrders({ force: true })
    loadFuelAndAccountData({ force: true })
    checkBackgroundPermissionHealth()

    // Carregar contagem de mensagens não lidas no chat do entregador
    if (user?.id) {
      chatService
        .getUnreadCount(user.id)
        .then((cnt) => setUnreadChatCount(cnt))
        .catch(() => {})
    }

    // Checar primeira abertura do app para solicitar isenção de otimização de bateria (uma única vez)
    if (typeof window !== 'undefined' && user?.id) {
      try {
        const batteryAck = localStorage.getItem(BATTERY_OPTIMIZATION_ACK_KEY)
        if (!batteryAck) {
          const timer = setTimeout(() => {
            setIsBatteryGuideOpen(true)
          }, 1200)
          return () => clearTimeout(timer)
        }
      } catch (err) {
        console.warn('Erro ao checar BATTERY_OPTIMIZATION_ACK_KEY:', err)
      }
    }

    // Checar se é a primeira abertura do app do entregador para exibir o tutorial de boas-vindas
    if (typeof window !== 'undefined' && user?.id) {
      try {
        const tutorialSeen = localStorage.getItem(COURIER_REDIRECTION_TUTORIAL_KEY)
        if (!tutorialSeen) {
          // Delay sutil para carregar a tela primeiro
          const timer = setTimeout(() => {
            setIsTutorialModalOpen(true)
          }, 800)
          return () => clearTimeout(timer)
        }
      } catch (err) {
        console.warn('Erro ao verificar tutorial em localStorage:', err)
      }
    }
  }, [user?.id])

  // Ref para acompanhar se há rota ativa sem recriar timers/intervals de polling
  const hasActiveStartedRouteRef = useRef<boolean>(false)
  const lastPollingTickRef = useRef<number>(Date.now())
  // Ref do throttle anti-echo: limita recargas por updates recorrentes de pedido em trânsito
  const lastInTransitEchoReloadRef = useRef<number>(0)

  // REFORÇO DE RECEPÇÃO ECONÔMICO:
  // - Pausa polling de pedidos quando app está em background (document.hidden) para economizar bateria e rede
  // - Retoma com força única ao voltar ao foco (visibilitychange / focus) ou online
  // - Polling adaptativo: 35s se rota ativa, 60s se sem rota ativa (Causa 4)
  useEffect(() => {
    if (!user?.id) return

    // Checagem a cada 5s para disparar o polling no intervalo adequado (35s rota ativa / 60s ocioso)
    const intervalTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return // Economiza rede e bateria quando tela apagada / app em background
      }
      const now = Date.now()
      const threshold = hasActiveStartedRouteRef.current ? 35000 : 60000
      if (now - lastPollingTickRef.current >= threshold) {
        lastPollingTickRef.current = now
        loadCourierOrders()
      }
    }, 5000)

    // 2. Ao voltar para foco (visibilitychange / focus) — dispara apenas 1 recarga com throttle
    const handleVisibilityOrFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        lastPollingTickRef.current = Date.now()
        loadCourierOrders({ force: true })
        loadFuelAndAccountData({ force: true })
        checkBackgroundPermissionHealth()
      }
    }

    // 3. Ao voltar a ficar online
    const handleNetworkOnline = () => {
      lastPollingTickRef.current = Date.now()
      loadCourierOrders({ force: true })
      loadFuelAndAccountData({ force: true })
    }

    document.addEventListener('visibilitychange', handleVisibilityOrFocus)
    window.addEventListener('focus', handleVisibilityOrFocus)
    window.addEventListener('online', handleNetworkOnline)

    return () => {
      clearInterval(intervalTimer)
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus)
      window.removeEventListener('focus', handleVisibilityOrFocus)
      window.removeEventListener('online', handleNetworkOnline)
    }
  }, [user?.id])

  // Realtime hook para pedidos (CORREÇÃO 2: guarda estrita por pertencimento ou fila chegando)
  useRealtime<OrderRecord>('orders', (e) => {
    if (!user?.id) return
    if (e.action === 'create' || e.action === 'update' || e.action === 'delete') {
      const isMyOrder = e.record.courier_id === user.id
      const isQueueComing = !hasActiveStartedRouteRef.current && e.record.route_released === true

      // Se o pedido não pertence ao entregador E não é fila liberada para quem está sem rota ativa, ignora em silêncio
      if (!isMyOrder && !isQueueComing) {
        return
      }

      if (
        (e.action === 'create' || e.action === 'update') &&
        isMyOrder &&
        (e.record.route_released === true ||
          e.record.status === 'in_transit' ||
          e.record.status === 'delivered')
      ) {
        // Se a rota já está iniciada e chega um pedido novo com sequence maior, notifica inclusão
        const isAlreadyInRoute = activeStartedOrders.some((o) => o.id === e.record.id)
        if (hasActiveStartedRoute && !isAlreadyInRoute && e.record.status === 'in_transit') {
          notifyCourierNewDelivery(
            '📦 Nova Parada Incluída na Rota!',
            `O pedido ${e.record.tracking_code} foi adicionado como parada #${e.record.sequence || 'nova'} na sua rota atual.`,
          )
        } else {
          notifyCourierNewDelivery(
            '📦 Nova Rota Liberada!',
            `Pedido ${e.record.tracking_code} está liberado para entrega na sua rota.`,
          )
        }
      }
      // DEFESA CONTRA ECOS: pedidos em trânsito geram atualizações constantes (GPS/ETA/ordem);
      // recarregar o conjunto completo a cada update alimenta rajadas de leitura/escrita sob carga.
      // Throttle: no máximo 1 recarga a cada 10s para ecos de update do MESMO pedido em trânsito;
      // create/delete e mudanças de estado relevante continuam recarregando imediatamente.
      const isOwnInTransitEcho =
        e.action === 'update' &&
        isMyOrder &&
        e.record.status === 'in_transit' &&
        e.record.route_released === true
      if (isOwnInTransitEcho) {
        const nowTs = Date.now()
        if (nowTs - lastInTransitEchoReloadRef.current < 10000) return
        lastInTransitEchoReloadRef.current = nowTs
      } else {
        lastInTransitEchoReloadRef.current = 0
      }
      loadCourierOrders({ force: isOwnInTransitEcho ? false : true })
      loadFuelAndAccountData()
    }
  })

  // Realtime para mensagens do chat
  useRealtime<any>('chat_messages', (e) => {
    if (!user?.id) return
    if (e.action === 'create' || e.action === 'update' || e.action === 'delete') {
      chatService
        .getUnreadCount(user.id)
        .then((cnt) => setUnreadChatCount(cnt))
        .catch(() => {})
    }
  })

  // Realtime para adiantamentos de combustível (CORREÇÃO 3: recarga restrita ao entregador) com debounce de ~3s
  useRealtime<FuelAdvanceRecord>(
    'fuel_advances',
    (e) => {
      if (user?.id && e.record.courier_id === user.id) {
        if (e.action === 'create') {
          toast.success(
            `⛽ Novo adiantamento recebido: R$ ${Number(e.record.amount || 0).toFixed(2)}`,
          )
        }
        loadFuelAndAccountData()
      }
    },
    true,
  )

  // Realtime para desvios de rota (CORREÇÃO 3: recarga restrita ao entregador) com debounce de ~3s
  useRealtime<OffRouteEventRecord>(
    'off_route_events',
    (e) => {
      if (user?.id && e.record.courier_id === user.id) {
        loadFuelAndAccountData()
      }
    },
    true,
  )

  // Realtime para notificações / avisos de desvio e chegada à base
  useRealtime<NotificationRecord>('notifications', (e) => {
    if (e.action === 'create' && (!e.record.user_id || e.record.user_id === user?.id)) {
      if (e.record.type === 'off_route') {
        const dedupeKey = `notif-${e.record.id || `${e.record.type}-${e.record.order_id}-${e.record.created}`}`
        if (shouldDisplayToast(dedupeKey)) {
          triggerForcedAlert('off_route', {
            trackingCode: e.record.order_id,
          })
          sendBrowserPushNotification(e.record.title, e.record.message)
        }
      } else if (
        e.record.type === 'warning' &&
        (e.record.title?.includes('Chegada à Base') || e.record.title?.includes('chegou à base'))
      ) {
        const dedupeKey = `notif-base-${e.record.id || `${e.record.type}-${e.record.created}`}`
        if (shouldDisplayToast(dedupeKey)) {
          triggerForcedAlert('at_base_unfinalized', {
            openRouteDuration: e.record.message,
          })
          sendBrowserPushNotification(e.record.title, e.record.message)
        }
      }
    }
  })

  // Captura do nível de bateria com prioridade nativa real:
  // 1. nativeGpsBridge.getNativeBatteryLevel() (Android BatteryManager real via APK)
  // 2. navigator.getBattery() (Web Battery API onde suportado)
  // Se indisponível, retorna null — NUNCA 0 como valor falso.
  const getBatteryLevel = async (): Promise<number | null> => {
    // 1. Tentar leitura nativa no APK
    const nativeLevel = nativeGpsBridge.getNativeBatteryLevel()
    if (typeof nativeLevel === 'number' && nativeLevel > 0 && nativeLevel <= 100) {
      return nativeLevel
    }

    // 2. Fallback Web Battery API
    try {
      const nav = typeof navigator !== 'undefined' ? (navigator as any) : null
      if (nav && typeof nav.getBattery === 'function') {
        const battery = await nav.getBattery()
        if (typeof battery?.level === 'number' && !isNaN(battery.level) && battery.level > 0) {
          const pct = Math.round(battery.level * 100)
          if (pct > 0 && pct <= 100) {
            return pct
          }
        }
      }
    } catch {
      /* ignore */
    }
    return null
  }

  // Pedidos da rota atual que já foram iniciados mas ainda NÃO foram finalizados na base
  // Regra do Usuário: "O APP DO ENTREGADOR PRECISA FINALIZAR CADA ENTREGA E NO FINAL DA BASE PONTO DE CHEGADA ELE FINALIZA ROTA INTEIRA. ELE SÓ RECEBE UMA NOVA ROTA QUANDO FINALIZAR A ROTA ATUAL."
  // Proteção: apenas pedidos válidos e não cancelados contam como rota iniciada ativa.
  const activeStartedOrders = orders.filter(
    (o) =>
      o.route_started === true &&
      (o.route_finished === false || o.route_finished === null || o.route_finished === undefined) &&
      o.status !== 'cancelled',
  )

  const hasActiveStartedRoute = activeStartedOrders.length > 0

  // Atualizar a ref para manter sincronismo com os intervals e handlers sem re-renderizar
  useEffect(() => {
    hasActiveStartedRouteRef.current = hasActiveStartedRoute
  }, [hasActiveStartedRoute])

  // FILA DE ROTAS:
  // Se houver uma rota em andamento (route_started=true e route_finished!=true):
  // 1. A rota visível e executável no app é EXCLUSIVAMENTE composta pelos pedidos dessa rota ativa.
  // 2. Pedidos liberados depois (route_released=true mas com route_started!=true) NÃO entram nas paradas executáveis; ficam na fila de espera.
  // Se NÃO houver rota em andamento ativa:
  // Todas as entregas atribuídas/liberadas formam a próxima rota pronta para ser aceita/iniciada.
  const { currentRouteOrders, queuedOrders, activeDeliveries } = useMemo(() => {
    if (hasActiveStartedRoute) {
      // Pedidos da rota ativa em andamento
      const current = activeStartedOrders
      // Pedidos liberados pelo vendedor que aguardam a conclusão da rota atual
      const queued = orders.filter(
        (o) =>
          o.route_released === true &&
          !o.route_started &&
          o.status !== 'delivered' &&
          o.status !== 'cancelled',
      )
      // As entregas executáveis no app são apenas as da rota ativa que ainda não foram finalizadas.
      // Elimina fallback silencioso ?? 9999: usa ordem canônica por sequence válida,
      // desempate determinístico por created e ID.
      const executables = [...current]
        .filter((o) => o.status === 'in_transit' || o.status === 'assigned')
        .sort((a, b) => {
          const hasSeqA = a.sequence !== null && a.sequence !== undefined && a.sequence > 0
          const hasSeqB = b.sequence !== null && b.sequence !== undefined && b.sequence > 0
          if (hasSeqA && hasSeqB && a.sequence !== b.sequence) {
            return (a.sequence as number) - (b.sequence as number)
          }
          if (hasSeqA && !hasSeqB) return -1
          if (!hasSeqA && hasSeqB) return 1
          const timeA = new Date(a.route_released_at || a.created || 0).getTime()
          const timeB = new Date(b.route_released_at || b.created || 0).getTime()
          if (timeA !== timeB) return timeA - timeB
          return a.id.localeCompare(b.id)
        })

      return {
        currentRouteOrders: current,
        queuedOrders: queued,
        activeDeliveries: executables,
      }
    }

    // Não há rota ativa iniciada: pedidos liberados pelo vendedor prontos para aceite
    // Regra: Qualquer pedido liberado e não iniciado (ou assigned) fica IMEDIATAMENTE disponível
    // para o entregador aceitar a rota. Se existirem lotes diferentes, a rota mais recente liberada
    // ou todos os pedidos liberados ficam visíveis para início imediato, sem ficar oculto.
    const unstartedReleased = orders.filter(
      (o) =>
        (o.route_released === true || o.status === 'assigned') &&
        !o.route_started &&
        o.status !== 'delivered' &&
        o.status !== 'cancelled',
    )

    if (unstartedReleased.length === 0) {
      return {
        currentRouteOrders: [],
        queuedOrders: [],
        activeDeliveries: [],
      }
    }

    // Ordenar por sequência e liberação/criação SEM fallback arbitrário 9999
    // Todas as entregas liberadas não iniciadas compõem a rota pronta para ser aceita
    const currentSorted = [...unstartedReleased].sort((a, b) => {
      const hasSeqA = a.sequence !== null && a.sequence !== undefined && a.sequence > 0
      const hasSeqB = b.sequence !== null && b.sequence !== undefined && b.sequence > 0
      if (hasSeqA && hasSeqB && a.sequence !== b.sequence) {
        return (a.sequence as number) - (b.sequence as number)
      }
      if (hasSeqA && !hasSeqB) return -1
      if (!hasSeqA && hasSeqB) return 1
      const timeA = new Date(a.route_released_at || a.created || 0).getTime()
      const timeB = new Date(b.route_released_at || b.created || 0).getTime()
      if (timeA !== timeB) return timeA - timeB
      return a.id.localeCompare(b.id)
    })

    return {
      currentRouteOrders: currentSorted,
      queuedOrders: [],
      activeDeliveries: currentSorted,
    }
  }, [hasActiveStartedRoute, activeStartedOrders, orders])

  // Estado da rota: já foi aceita / iniciada pelo entregador?
  const isRouteStarted = hasActiveStartedRoute

  // Refs de controle para DEDUPE e LOCK contra concorrência no envio de GPS:
  // - Intervalo mínimo RÍGIDO de 30s entre envios reais (throttle estrito contra rajadas).
  // - Deduplicação: não enviar novo se mudou < 10m OU accuracy continua >= 500m (sem fix).
  // - Retry com backoff exponencial (10s, 30s, 60s), máx 3 tentativas, nunca loop infinito.
  const lastRecordedGpsRef = useRef<{
    lat: number
    lng: number
    accuracy?: number
    timestamp: number
  } | null>(null)
  const isSendingLocationRef = useRef<boolean>(false)
  const isFlushingBufferRef = useRef(false)
  const isFetchingPositionRef = useRef<boolean>(false)
  const retryCountRef = useRef<number>(0)
  const retryTimeoutRef = useRef<any>(null)
  const triggerImmediateGpsRef = useRef<(() => void) | null>(null)
  const wakeLockSentinelRef = useRef<any>(null)

  // Geofence de chegada à base: confirmação por 2 leituras consecutivas <= 120m
  const baseGeofenceHitCountRef = useRef<number>(0)
  const isAutoFinishingRouteRef = useRef<boolean>(false)

  // Escuta evento global de falha de resequenciamento para exibir banner na rota do entregador
  useEffect(() => {
    const handleResequenceFailure = (evt: any) => {
      const detail = evt?.detail
      if (!detail) return
      // Se a falha afeta este entregador ou é global
      if (!detail.courierId || detail.courierId === user?.id) {
        setResequenceFailureBanner({
          message:
            'Aviso de Rota: a sincronização do menor trajeto viário encontrou oscilação de rede. A ordem segura foi preservada e novas tentativas serão feitas automaticamente.',
          timestamp: detail.timestamp || new Date().toISOString(),
        })
      }
    }
    window.addEventListener('rotaly_resequence_failed', handleResequenceFailure)
    return () => {
      window.removeEventListener('rotaly_resequence_failed', handleResequenceFailure)
    }
  }, [user?.id])

  // Assinatura reativa da contagem do buffer offline e listeners de conectividade online/offline
  useEffect(() => {
    const courierId = user?.id || ''
    // Inscrever na contagem de pontos do buffer
    const unsubscribeBuffer = offlineTelemetryBuffer.subscribe(courierId, (count) => {
      setPendingBufferedPoints(count)
    })

    const handleOnline = async () => {
      setIsOnline(true)
      // Ao voltar online, disparar flush idempotente do buffer E sincronização de ações de redirecionamento
      if (user?.id) {
        setIsFlushingBuffer(true)
        isFlushingBufferRef.current = true
        try {
          const res = await offlineTelemetryBuffer.flush(user.id)
          if (res.sent > 0) {
            toast.success(`📶 Conexão restabelecida! ${res.sent} pontos sincronizados com a Torre.`)
          }
        } catch (e) {
          console.warn('Falha ao flush do buffer offline:', e)
        } finally {
          setIsFlushingBuffer(false)
          isFlushingBufferRef.current = false
        }

        // Sincronizar ações de redirecionamento pendentes no IndexedDB
        try {
          const pendingRedirs = await offlineRouteStorage.getPendingRedirectionActions(user.id)
          if (pendingRedirs.length > 0) {
            const syncedIds: string[] = []
            for (const act of pendingRedirs) {
              try {
                if (act.action === 'initiate' && act.pointA) {
                  await deliveryService.initiateDeliveryRedirection({
                    orderId: act.orderId,
                    courierId: act.courierId,
                    pointALat: act.pointA.lat,
                    pointALng: act.pointA.lng,
                    pointAAt: act.pointA.at,
                    newAddressText: act.newAddress,
                  })
                  syncedIds.push(act.id)
                } else if (act.action === 'confirm' && act.pointB) {
                  const targetOrder = orders.find((o) => o.id === act.orderId)
                  if (targetOrder) {
                    await deliveryService.confirmDeliveryRedirection({
                      order: targetOrder,
                      courierId: act.courierId,
                      pointBLat: act.pointB.lat,
                      pointBLng: act.pointB.lng,
                      pointBAt: act.pointB.at,
                      newAddressText: act.newAddress || '',
                      updateCustomerAddressOfficial: act.updateCustomerAddress ?? true,
                      receiverName: act.receiverName,
                      notes: act.notes,
                    })
                    syncedIds.push(act.id)
                  }
                }
              } catch (actErr) {
                console.warn('[CourierApp] Falha ao sincronizar ação offline:', act.id, actErr)
              }
            }
            if (syncedIds.length > 0) {
              await offlineRouteStorage.removeRedirectionActions(user.id, syncedIds)
              loadCourierOrders()
              toast.success(`Redirecionamento offline sincronizado com sucesso!`)
            }
          }
        } catch (syncErr) {
          console.warn('[CourierApp] Erro na sincronização de redirecionamento offline:', syncErr)
        }

        // Ping imediato de posição fresca (maximumAge: 0)
        if (triggerImmediateGpsRef.current) {
          triggerImmediateGpsRef.current()
        }
      }
    }

    const handleOffline = () => {
      setIsOnline(false)
      toast.warning('📴 Sem sinal de internet. Os pontos de GPS serão salvos no buffer offline.')
    }

    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)

    // Se já estiver online e tiver pontos pendentes, tenta flush na montagem
    if (navigator.onLine && user?.id && offlineTelemetryBuffer.size(user.id) > 0) {
      handleOnline()
    }

    return () => {
      unsubscribeBuffer()
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
    }
  }, [user?.id])

  // Gerenciamento de Wake Lock para manter a tela ativa durante a rota ativa
  // PATCH 5: Wake lock contínuo — re-adquire no visibilitychange quando visível, libera ao encerrar/cancelar rota
  useEffect(() => {
    let released = false

    const requestWakeLock = async () => {
      if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) {
        setWakeLockSupported(false)
        return
      }
      // Solicitar apenas se estiver em rota ativa
      if (!hasActiveStartedRoute) {
        if (wakeLockSentinelRef.current) {
          try {
            await wakeLockSentinelRef.current.release()
          } catch {
            /* ignore */
          }
          wakeLockSentinelRef.current = null
          setIsWakeLockActive(false)
        }
        return
      }

      try {
        if (!wakeLockSentinelRef.current || wakeLockSentinelRef.current.released) {
          const sentinel = await (navigator as any).wakeLock.request('screen')
          if (released) {
            sentinel.release().catch(() => {})
            return
          }
          wakeLockSentinelRef.current = sentinel
          setIsWakeLockActive(true)
          sentinel.addEventListener('release', () => {
            if (wakeLockSentinelRef.current === sentinel) {
              wakeLockSentinelRef.current = null
              setIsWakeLockActive(false)
            }
          })
        }
      } catch (err) {
        console.warn('Wake Lock request falhou ou não permitido no navegador:', err)
        setWakeLockSupported(false)
        setIsWakeLockActive(false)
      }
    }

    requestWakeLock()

    const handleVisibilityChangeForWakeLock = () => {
      if (document.visibilityState === 'visible' && hasActiveStartedRoute) {
        requestWakeLock()
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityChangeForWakeLock)

    return () => {
      released = true
      document.removeEventListener('visibilitychange', handleVisibilityChangeForWakeLock)
      if (wakeLockSentinelRef.current) {
        wakeLockSentinelRef.current.release().catch(() => {})
        wakeLockSentinelRef.current = null
        setIsWakeLockActive(false)
      }
    }
  }, [hasActiveStartedRoute])

  // Telemetria GPS contínua via watchPosition enquanto houver rota ativa
  // Com fallback automático, flush em online/visibilitychange e ping imediato fresco (maximumAge: 0)
  useEffect(() => {
    if (!user || !isGpsActive) return

    let isEffectActive = true
    let watchId: number | null = null
    let fallbackPollTimer: any = null

    const clearFallbackTimer = () => {
      if (fallbackPollTimer) {
        clearTimeout(fallbackPollTimer)
        fallbackPollTimer = null
      }
    }

    const processAndSendGps = async (
      lat: number,
      lng: number,
      speedVal?: number | null,
      accuracyVal?: number,
      forceSend = false,
    ) => {
      setCurrentCourierLocation({ lat, lng })
      // Se conseguiu ler o GPS com sucesso, restaura imediatamente para ativo
      setGpsStatus('active')
      setGpsFailureDetail('none')

      // GPS À PROVA DE SILÊNCIO (REGRA ATUALIZADA):
      // O serviço nativo (Foreground Service) é a fonte primária quando está REALMENTE entregando pings.
      // Se não houver pings confirmados do nativo há mais de 3 minutos (ou se o nativo nunca enviou),
      // a camada JavaScript assume automaticamente a gravação em locations para garantir telemetria contínua.
      // Quando o nativo retoma a entrega, a camada JS volta a ficar em espera.
      // O backend deduplica fluxos intercalados (janela 5s/10m com prioridade ao nativo).
      if (nativeGpsBridge.isNativeEnvironment()) {
        const trackingState = nativeGpsBridge.getRealTrackingState?.()
        const lastNativePing = trackingState?.lastLocationTime || 0
        const isNativeActivelyDelivering =
          trackingState?.isTracking &&
          lastNativePing > 0 &&
          Date.now() - lastNativePing < 3 * 60 * 1000

        if (isNativeActivelyDelivering) {
          // Nativo ativo e entregando pings frescos: apenas atualiza UI local sem duplicar
          const nowTs = Date.now()
          setLastSuccessfulPingTimestamp(nowTs)
          setMinutesSinceLastPing(0)
          return
        } else {
          // Nativo silencioso (>3min) ou inativo: fallback automático via camada JS
          console.warn(
            '[GPS Fallback JS] Nativo silencioso ou ausente há >3 min. Camada JavaScript gravando telemetria...',
          )
        }
      }

      // Se outra gravação já estiver em voo, não enviar simultaneamente
      if (isSendingLocationRef.current) return

      const now = Date.now()

      // FILTRO DE SANIDADE DE TELEMETRIA:
      // Descartar pings absurdos ou zumbis (accuracy >= 100m, vel > 200 km/h, saltos impossíveis, coordenadas congeladas)
      if (typeof accuracyVal === 'number' && accuracyVal >= 100) {
        console.warn(
          '[TELEMETRIA] Ping descartado por baixa precisão ou zumbi (accuracy >= 100m):',
          accuracyVal,
        )
        return
      }

      const last = lastRecordedGpsRef.current
      if (last && last.timestamp) {
        const distMeters = haversineDistanceMeters(last.lat, last.lng, lat, lng)
        const isFrozenCoord =
          (Math.abs(last.lat - lat) < 0.000001 && Math.abs(last.lng - lng) < 0.000001) ||
          distMeters < 0.5
        if (isFrozenCoord) {
          // Coordenada congelada: atualiza apenas referência local sem persistir no backend
          lastRecordedGpsRef.current = { lat, lng, accuracy: accuracyVal, timestamp: now }
          return
        }

        const deltaSec = Math.max(0.5, (now - last.timestamp) / 1000)
        const speedKmh = (distMeters / deltaSec) * 3.6
        if (speedKmh > 200) {
          console.warn('[TELEMETRIA] Salto/teleporte impossível descartado (>200 km/h):', {
            speedKmh: Math.round(speedKmh),
            distMeters: Math.round(distMeters),
            deltaSec,
          })
          return
        }
      }

      // ITEM K2: GATILHO DE DISTÂNCIA / TEMPO ADAPTATIVO
      // Disparar ping no MENOR entre 30 segundos de intervalo MÁXIMO OU 15–20 metros de deslocamento.
      // O intervalo de 30 segundos é MÁXIMO, nunca cadência fixa exclusiva.
      // Perto da parada (<300m), o tempo máximo reduz para 10s ou 10m de deslocamento.
      let distToTargetStopMeters = 9999
      if (
        currentActiveDelivery &&
        currentActiveDelivery.end_address_lat &&
        currentActiveDelivery.end_address_lng
      ) {
        distToTargetStopMeters = haversineDistanceMeters(
          lat,
          lng,
          currentActiveDelivery.end_address_lat,
          currentActiveDelivery.end_address_lng,
        )
      } else if (isReturningToBase && baseCoordinates.lat && baseCoordinates.lng) {
        distToTargetStopMeters = haversineDistanceMeters(
          lat,
          lng,
          baseCoordinates.lat,
          baseCoordinates.lng,
        )
      }

      // Cadência contínua ágil:
      // Em rota ativa, pings a cada ~5s a 10s se houver movimento (>=8m), ou no máximo a cada 15s parado
      const isNearStop = distToTargetStopMeters < 300
      const maxTimeIntervalSeconds = isNearStop ? 8 : 15
      const distanceThresholdMeters = isNearStop ? 8 : 12

      if (last && !forceSend) {
        const timeDiffSeconds = (now - last.timestamp) / 1000
        const distanceDiffMeters = haversineDistanceMeters(last.lat, last.lng, lat, lng)
        const isWeakFix = (accuracyVal ?? 2000) >= 500 || (last.accuracy ?? 2000) >= 500

        // REGRA A: NUNCA reenviar coordenada idêntica consecutiva
        const isExactSameCoord =
          Math.abs(last.lat - lat) < 0.0000001 && Math.abs(last.lng - lng) < 0.0000001

        if (isExactSameCoord && distanceDiffMeters < 0.5) {
          // Coordenada congelada/idêntica: apenas atualiza o timestamp da referência local sem emitir ping redundante
          lastRecordedGpsRef.current = { lat, lng, accuracy: accuracyVal, timestamp: now }
          return
        }

        // Dispara se atingiu o deslocamento de 15-20m (distanceThresholdMeters) OU se atingiu o tempo máximo (30s)
        const triggeredByDistance =
          distanceDiffMeters >= distanceThresholdMeters && timeDiffSeconds >= 3
        const triggeredByMaxTime = timeDiffSeconds >= maxTimeIntervalSeconds

        if (!triggeredByDistance && !triggeredByMaxTime) {
          return
        }

        // Se mudou menos de 5m e acurácia continua fraca/sem-fix, rejeita novo envio imediato antes de 45s
        if (distanceDiffMeters < 5 && isWeakFix && timeDiffSeconds < 45) {
          return
        }
      }

      isSendingLocationRef.current = true
      let batteryLevel: number | null = null
      let speed = 0
      try {
        batteryLevel = await getBatteryLevel()

        // Cálculo de velocidade com proteção contra velocidade residual antiga:
        // Quando a velocidade real < 2 km/h ou delta de distância < 2m, FORÇAR speed = 0.
        const deltaDist = last ? haversineDistanceMeters(last.lat, last.lng, lat, lng) : 0
        const deltaSeconds = last ? (now - last.timestamp) / 1000 : 0
        const calculatedSpeedKmh =
          deltaSeconds > 0 && deltaSeconds < 120 ? (deltaDist / deltaSeconds) * 3.6 : 0

        if (deltaDist < 2 || calculatedSpeedKmh < 2) {
          speed = 0
        } else if (typeof speedVal === 'number' && !isNaN(speedVal) && speedVal > 0) {
          const rawSpeedKmh = Math.round(speedVal * 3.6)
          speed = rawSpeedKmh < 2 ? 0 : rawSpeedKmh
        } else {
          speed = Math.round(calculatedSpeedKmh)
        }

        const isWeak = (accuracyVal ?? 2000) >= 500
        const gpsReason = isWeak ? 'sem-fix' : ''
        const sanitizedHeading = typeof (last ? 0 : 0) === 'number' ? 0 : 0 // heading real ou 0
        // Sanitizar payload antes do envio
        const sanitizedPayload = deliveryService.sanitizeLocationPayload({
          userId: user.id,
          lat,
          lng,
          speed,
          heading: sanitizedHeading,
          batteryLevel: batteryLevel ?? undefined,
          accuracy: accuracyVal,
          gpsStatus: 'active',
          gpsReason,
          offlineBuffered: false,
        })

        // Tentar envio normal online
        await deliveryService.updateCourierLocation(
          sanitizedPayload.user_id!,
          sanitizedPayload.lat!,
          sanitizedPayload.lng!,
          sanitizedPayload.speed,
          sanitizedPayload.heading,
          sanitizedPayload.battery_level,
          {
            gps_status: sanitizedPayload.gps_status,
            gps_reason: sanitizedPayload.gps_reason,
            offline_buffered: false,
            accuracy: sanitizedPayload.accuracy,
          },
        )

        // Registrar timestamp do último ping online transmitido com sucesso
        offlineTelemetryBuffer.recordSuccessfulOnlinePing(user.id, now)
        setLastSuccessfulPingTimestamp(now)
        setMinutesSinceLastPing(0)

        // Sucesso: atualiza referência e reseta contador de retry
        lastRecordedGpsRef.current = { lat, lng, accuracy: accuracyVal, timestamp: now }
        retryCountRef.current = 0
        if (retryTimeoutRef.current) {
          clearTimeout(retryTimeoutRef.current)
          retryTimeoutRef.current = null
        }

        // Se houver pontos no buffer que aguardavam sinal, tenta flush agora que a rede respondeu (protegido pela trava isSendingLocationRef)
        if (
          offlineTelemetryBuffer.size(user.id) > 0 &&
          !isFlushingBufferRef.current &&
          !isSendingLocationRef.current
        ) {
          offlineTelemetryBuffer.flush(user.id).catch(() => {})
        }
      } catch (e: any) {
        // Log de falha padronizado
        console.warn('[TELEMETRIA POCKETBASE 400/FAIL]', {
          status: e?.status,
          message: e?.message,
          fieldErrors: e?.data?.data || e?.data,
          payload: {
            userId: user.id,
            lat,
            lng,
            speed,
            heading: 0,
            accuracy: accuracyVal,
            batteryLevel: batteryLevel ?? undefined,
          },
        })

        // REQUISITO: Aceitar 400 descartando o payload rejeitado (evita loop infinito de rejeição do backend)
        // Apenas falhas de rede / sinal fraco entram no buffer offline para retry controlado (1/min)
        if (hasActiveStartedRoute && e?.status !== 400) {
          const reasonCode = (accuracyVal ?? 2000) >= 500 ? 'sem-fix' : 'network_offline'
          offlineTelemetryBuffer.enqueuePoint({
            userId: user.id,
            lat,
            lng,
            speed,
            heading: 0,
            accuracy: accuracyVal,
            batteryLevel: batteryLevel ?? undefined,
            timestamp: now,
            reason: reasonCode,
          })
        }

        if (e?.status === 400) {
          retryCountRef.current = 0
          if (retryTimeoutRef.current) {
            clearTimeout(retryTimeoutRef.current)
            retryTimeoutRef.current = null
          }
        } else {
          // RETRY COM BACKOFF EXPONENCIAL (10s, 30s, 60s) — NO MÁXIMO 3 TENTATIVAS PARA REDE/5xx
          if (retryCountRef.current < 3 && isEffectActive) {
            retryCountRef.current += 1
            const backoffDelays = [10000, 30000, 60000] // 10s, 30s, 60s
            const delayMs = backoffDelays[retryCountRef.current - 1] || 60000

            if (retryTimeoutRef.current) clearTimeout(retryTimeoutRef.current)
            retryTimeoutRef.current = setTimeout(() => {
              if (isEffectActive) {
                processAndSendGps(lat, lng, speedVal, accuracyVal, true)
              }
            }, delayMs)
          } else {
            // Atingiu o teto de 3 tentativas: encerra o ciclo de retries para nunca entrar em loop de rajada
            retryCountRef.current = 0
          }
        }
      } finally {
        isSendingLocationRef.current = false
      }
    }

    // Leitura fresca imediata de posição (maximumAge: 0)
    const requestFreshImmediatePosition = () => {
      if (!isEffectActive || typeof navigator === 'undefined' || !navigator.geolocation) return
      if (isFetchingPositionRef.current) return
      isFetchingPositionRef.current = true

      navigator.geolocation.getCurrentPosition(
        (pos) => {
          isFetchingPositionRef.current = false
          if (!isEffectActive) return
          processAndSendGps(
            pos.coords.latitude,
            pos.coords.longitude,
            pos.coords.speed,
            pos.coords.accuracy,
            true, // forceSend imediato
          )
        },
        (err) => {
          isFetchingPositionRef.current = false
          console.warn('Fresh immediate position falhou:', err?.code, err?.message)
        },
        { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 },
      )
    }

    // Iniciar Foreground Service nativo Android caso estejamos no APK nativo (~5s de cadência contínua)
    if (hasActiveStartedRoute && nativeGpsBridge.isNativeEnvironment()) {
      const pbToken = (deliveryService as any).getToken?.() || pb.authStore.token || ''
      const pbBaseUrl = pb.baseUrl || window.location.origin

      nativeGpsBridge
        .startTracking({
          userId: user.id,
          baseUrl: pbBaseUrl,
          token: pbToken ? `Bearer ${pbToken}` : '',
          notificationTitle: 'Rastreamento de Entregas Rotaly',
          notificationText: 'GPS em segundo plano ativo para cômputo da rota e segurança',
          minIntervalMs: 5000,
          minDistanceMeters: 10,
        })
        .catch((e) => console.warn('Erro ao iniciar native foreground GPS:', e))
    }

    // Escutar coordenadas da ponte nativa Android apenas para atualizar estado da UI local (sem enviar para o backend)
    const unsubscribeNativeGps = nativeGpsBridge.onLocation((coord) => {
      if (!isEffectActive) return
      setCurrentCourierLocation({ lat: coord.latitude, lng: coord.longitude })
      setGpsStatus('active')
      setGpsFailureDetail('none')
      const now = Date.now()
      setLastSuccessfulPingTimestamp(now)
      setMinutesSinceLastPing(0)
    })

    // Iniciar watchPosition contínuo (fallback web ou padrão enquanto app aberto)
    if (typeof navigator !== 'undefined' && navigator.geolocation) {
      try {
        watchId = navigator.geolocation.watchPosition(
          (pos) => {
            if (!isEffectActive) return
            processAndSendGps(
              pos.coords.latitude,
              pos.coords.longitude,
              pos.coords.speed,
              pos.coords.accuracy,
              false,
            )
          },
          async (err) => {
            if (!isEffectActive) return
            console.warn('watchPosition erro de telemetria:', err?.code, err?.message)

            if (err.code === err.PERMISSION_DENIED) {
              setGpsStatus('disabled')
              setGpsFailureDetail('permission_denied')
            } else if (err.code === err.TIMEOUT) {
              setGpsStatus('offline')
              setGpsFailureDetail('weak_signal')
            } else if (err.code === err.POSITION_UNAVAILABLE) {
              setGpsStatus('offline')
              setGpsFailureDetail('position_unavailable')
            } else {
              setGpsStatus('offline')
              setGpsFailureDetail('weak_signal')
            }

            // Agendar retry de fallback se o watchPosition pausar silenciosamente
            clearFallbackTimer()
            fallbackPollTimer = setTimeout(() => {
              if (isEffectActive) requestFreshImmediatePosition()
            }, 12000)
          },
          {
            enableHighAccuracy: true,
            maximumAge: 5000,
            timeout: 20000,
          },
        )
      } catch (errWatch) {
        console.warn('Erro ao registrar watchPosition:', errWatch)
      }
    } else {
      setGpsStatus('disabled')
      setGpsFailureDetail('unsupported')
    }

    // Expor função de disparo imediato para listeners externos (botão retry, reconexão etc)
    triggerImmediateGpsRef.current = () => {
      requestFreshImmediatePosition()
    }

    // Disparo inicial com maximumAge 0 para garantir que a Torre receba a coordenada fresca imediatamente
    requestFreshImmediatePosition()

    // REAVALIAÇÃO QUANDO A TELA VOLTA / VISIBILITYCHANGE (item 1: flush de buffer E ping fresco com maximumAge: 0)
    const handleResume = async () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return
      }

      // Re-adquirir Wake Lock se rota estiver ativa
      if (hasActiveStartedRoute && typeof navigator !== 'undefined' && 'wakeLock' in navigator) {
        try {
          const sentinel = await (navigator as any).wakeLock?.request('screen')
          wakeLockSentinelRef.current = sentinel
          setIsWakeLockActive(true)
        } catch {
          /* ignore */
        }
      }

      // 1. Flush imediato do buffer offline (protegido contra disparos paralelos)
      if (
        user?.id &&
        offlineTelemetryBuffer.size(user.id) > 0 &&
        !isSendingLocationRef.current &&
        !isFlushingBufferRef.current
      ) {
        setIsFlushingBuffer(true)
        isFlushingBufferRef.current = true
        offlineTelemetryBuffer
          .flush(user.id)
          .catch(() => {})
          .finally(() => {
            setIsFlushingBuffer(false)
            isFlushingBufferRef.current = false
          })
      }

      // 2. Ping fresco imediato com maximumAge: 0
      requestFreshImmediatePosition()
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        handleResume()
      }
    }

    const handleWindowFocus = () => {
      handleResume()
    }

    const handlePageShow = (e: PageTransitionEvent) => {
      // Quando a página é restaurada pelo bfcache do Safari iOS
      if (e.persisted || document.visibilityState === 'visible') {
        handleResume()
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)
    window.addEventListener('focus', handleWindowFocus)
    window.addEventListener('pageshow', handlePageShow)

    return () => {
      isEffectActive = false
      unsubscribeNativeGps()
      if (watchId !== null && typeof navigator !== 'undefined' && navigator.geolocation) {
        navigator.geolocation.clearWatch(watchId)
        watchId = null
      }
      clearFallbackTimer()
      if (retryTimeoutRef.current) {
        clearTimeout(retryTimeoutRef.current)
        retryTimeoutRef.current = null
      }
      triggerImmediateGpsRef.current = null
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.removeEventListener('focus', handleWindowFocus)
      window.removeEventListener('pageshow', handlePageShow)
    }
  }, [user, isGpsActive, hasActiveStartedRoute])

  // Monitoramento periódico e flush a cada ciclo de 30s do buffer offline
  useEffect(() => {
    if (!user?.id) return

    const cycleInterval = setInterval(() => {
      if (
        navigator.onLine &&
        offlineTelemetryBuffer.size(user.id) > 0 &&
        !isFlushingBufferRef.current &&
        !isSendingLocationRef.current
      ) {
        setIsFlushingBuffer(true)
        isFlushingBufferRef.current = true
        offlineTelemetryBuffer
          .flush(user.id)
          .catch(() => {})
          .finally(() => {
            setIsFlushingBuffer(false)
            isFlushingBufferRef.current = false
          })
      }
    }, 30000)

    return () => clearInterval(cycleInterval)
  }, [user?.id])

  // Monitoramento periódico de "pings presos" em rota ativa (a cada 20 segundos)
  useEffect(() => {
    if (!hasActiveStartedRoute) {
      setMinutesSinceLastPing(0)
      return
    }

    const checkStalledPings = () => {
      const now = Date.now()
      let diffMs = now - lastSuccessfulPingTimestamp

      // Consultar estado real retornado pela ponte nativa se em ambiente nativo
      if (nativeGpsBridge.isNativeEnvironment()) {
        const state = (nativeGpsBridge as any).getRealTrackingState?.()
        if (state && state.lastPingAgeSeconds >= 0) {
          diffMs = state.lastPingAgeSeconds * 1000
        }
      }

      const diffMins = Math.floor(diffMs / 60000)
      setMinutesSinceLastPing(diffMins)
    }

    checkStalledPings()
    const timer = setInterval(checkStalledPings, 15000)
    return () => clearInterval(timer)
  }, [hasActiveStartedRoute, lastSuccessfulPingTimestamp])

  // Se todas as entregas individuais da rota ativa já foram concluídas (ou não há mais activeDeliveries pendentes)
  // mas a rota ainda não foi finalizada na base, o entregador está na etapa de RETORNO À BASE!
  const isReturningToBase =
    isRouteStarted &&
    activeDeliveries.length === 0 &&
    currentRouteOrders.length > 0 &&
    currentRouteOrders.every(
      (o) =>
        o.status === 'delivered' ||
        o.status === 'address_error' ||
        o.status === 'client_absent' ||
        o.status === 'cancelled',
    )

  // Coordenadas da BASE DE ORIGEM, usadas para guiar o retorno e para o cálculo de distância.
  //
  // CORREÇÃO 2026-11-10: a versão anterior preferia `end_address_lat/lng` antes de
  // `start_base_lat/lng`. Mas `end_address_*` é o ENDEREÇO DO ÚLTIMO CLIENTE da rota,
  // não a base — com isso o botão "Voltar para base" mandava o Google Maps de volta
  // para a primeira/última entrega, e a distância até a base saía errada.
  // A base é sempre `start_base_*`. `end_address_*` nunca entra aqui.
  const baseCoordinates = useMemo(() => {
    const anchor = currentRouteOrders[0] || orders[0]
    const baseLat = anchor?.start_base_lat
    const baseLng = anchor?.start_base_lng
    const latValida = typeof baseLat === 'number' && !isNaN(baseLat) && baseLat !== 0
    const lngValida = typeof baseLng === 'number' && !isNaN(baseLng) && baseLng !== 0
    return {
      name: anchor?.start_base_name || 'Base Operacional',
      address: anchor?.start_base_address || 'Base de Distribuição',
      lat: latValida ? (baseLat as number) : -22.6977499,
      lng: lngValida ? (baseLng as number) : -43.2936013,
    }
  }, [currentRouteOrders, orders])

  // Distância do entregador até a base no momento (em metros)
  const distanceToBaseMeters = useMemo(() => {
    if (!currentCourierLocation || !baseCoordinates.lat || !baseCoordinates.lng) return null
    const dMeters = haversineDistanceMeters(
      currentCourierLocation.lat,
      currentCourierLocation.lng,
      baseCoordinates.lat,
      baseCoordinates.lng,
    )
    return Math.round(dMeters)
  }, [currentCourierLocation, baseCoordinates])

  // O primeiro cliente não finalizado da sequência é o único ativo
  const currentActiveDelivery = activeDeliveries.length > 0 ? activeDeliveries[0] : null
  const subsequentDeliveries = activeDeliveries.slice(1)

  // Ação: Início imediato de Rota (SEM odômetro nem foto - ITEM 3: telemetria pura)
  const handleConfirmStartRoute = async () => {
    if (!user?.id) {
      toast.error('Entregador não autenticado.')
      return
    }

    if (activeDeliveries.length === 0) {
      toast.info('Não há clientes na rota liberada.')
      return
    }

    // GUARDA PRINCIPAL: Checar se o entregador já possui rota ativa em andamento antes de iniciar qualquer outra
    try {
      const activeCheck = await deliveryService.checkCourierActiveRoute(user.id)
      if (activeCheck.hasActiveRoute) {
        toast.error('Você já tem uma rota ativa — finalize antes de iniciar outra!', {
          description: `Existem ${activeCheck.activeOrdersCount} entregas em andamento. Conclua as entregas e encerre a rota na base.`,
          duration: 7000,
        })
        await loadCourierOrders({ force: true })
        return
      }
    } catch (checkErr) {
      console.warn('[CourierApp] Aviso na checagem de rota ativa:', checkErr)
    }

    // ITEM K3: HEALTH CHECK DE PERMISSÃO OBRIGATÓRIO ANTES DE INICIAR ROTA
    // Se a permissão ACCESS_BACKGROUND_LOCATION não estiver concedida no Android nativo, BLOQUEAR
    const isPermitted = await checkBackgroundPermissionHealth()
    if (!isPermitted) {
      setIsBackgroundPermissionModalOpen(true)
      toast.error('Permissão de segundo plano necessária para iniciar a rota.', {
        description:
          'Selecione "Permitir o tempo todo" para que seu trajeto não seja interrompido.',
        duration: 6000,
      })
      return
    }

    setIsStartingRoute(true)
    try {
      const orderIdsToStart = activeDeliveries.map((o) => o.id)
      // Carimbo canônico derivado no início de rota: startMin + dayKey + courierId
      await deliveryService.startCourierRoute(user.id, orderIdsToStart)
      setIsStartRouteModalOpen(false)
      toast.success('🚀 Rota iniciada! Telemetria ativa e rastreamento oficial em tempo real.', {
        duration: 4000,
      })

      // PATCH 5: Exibir modal de instruções de bateria ao iniciar rota
      // Se já reconhecido anteriormente no aparelho, exibe um lembrete curto via toast;
      // se não reconhecido ainda ou no primeiro uso do dia, abre o modal completo
      try {
        const lastAck = localStorage.getItem(BATTERY_OPTIMIZATION_ACK_KEY)
        if (!lastAck) {
          setIsBatteryGuideOpen(true)
        } else {
          toast.info(
            '🔋 Dica de Bateria: Mantenha a otimização de bateria desativada para GPS contínuo.',
            {
              duration: 4000,
            },
          )
        }
      } catch {
        setIsBatteryGuideOpen(true)
      }

      await loadCourierOrders()
    } catch (err) {
      console.error('Erro ao iniciar rota:', err)
      toast.error('Falha ao iniciar rota. Tente novamente.')
    } finally {
      setIsStartingRoute(false)
    }
  }

  // Ação: Iniciar rota diretamente ao aceitar
  const handleOpenStartRouteModal = () => {
    handleConfirmStartRoute()
  }

  // JANELA DESLIZANTE DE NAVEGAÇÃO INTELIGENTE (Google Maps com rota 100% otimizada):
  // Regra fundamental do Google Maps (dir/?api=1): o Maps visita ORIGIN -> WAYPOINTS (na ordem) -> DESTINATION.
  // Portanto, para o Maps guiar o entregador a começar pela PARADA ATUAL e avançar pelas seguintes:
  // - Se houver apenas a parada atual: waypoints = [], destination = parada atual.
  // - Se houver paradas seguintes: a janela tem até 10 paradas (1 destination + até 9 waypoints).
  //   A ÚLTIMA parada dessa janela deve ser o `destination` do Maps.
  //   As paradas anteriores (começando OBRIGATORIAMENTE pela parada ATUAL, seguida pelas próximas na ordem canônica)
  //   são passadas como `waypoints` (máximo 9 intermediários).
  // A cada entrega confirmada pelo entregador, a janela desliza automaticamente consumindo as paradas
  // restantes na sequência EXATA da rota otimizada do servidor (sem reordenação local).
  const buildSlidingWindowNavigationForOrder = (
    activeOrder?: OrderRecord | null,
  ): {
    finalDestination: {
      name: string
      address: string
      lat?: number
      lng?: number
    }
    firstStop: {
      name: string
      address: string
      lat?: number
      lng?: number
    }
    waypoints: Array<{
      lat?: number | string | null
      lng?: number | string | null
      address?: string | null
      label?: string | null
    }>
    totalPendingCount: number
    windowStopCount: number
  } | null => {
    if (!activeOrder) return null

    // Função auxiliar para extrair dados canônicos de uma parada
    const extractStopData = (o: OrderRecord) => {
      const cust = o.expand?.customer_id
      const targetLat =
        cust?.lat !== undefined && cust?.lat !== null && !isNaN(Number(cust.lat))
          ? Number(cust.lat)
          : o.end_address_lat !== undefined &&
              o.end_address_lat !== null &&
              !isNaN(Number(o.end_address_lat))
            ? Number(o.end_address_lat)
            : undefined
      const targetLng =
        cust?.lng !== undefined && cust?.lng !== null && !isNaN(Number(cust.lng))
          ? Number(cust.lng)
          : o.end_address_lng !== undefined &&
              o.end_address_lng !== null &&
              !isNaN(Number(o.end_address_lng))
            ? Number(o.end_address_lng)
            : undefined
      const targetAddress =
        cust?.address ||
        (cust?.street
          ? `${cust.street}${cust.complement ? `, ${cust.complement}` : ''} - ${cust.neighborhood || cust.city || ''}`
          : o.end_address_text || '')
      const targetName = cust?.name || o.end_address_name || 'Cliente'

      return {
        name: targetName,
        address: targetAddress,
        lat: targetLat,
        lng: targetLng,
      }
    }

    const currentStop = extractStopData(activeOrder)

    // Se a rota tem só 1 pedido ou não temos lista de pedidos, destino é a própria entrega
    if (currentRouteOrders.length <= 1) {
      return {
        finalDestination: currentStop,
        firstStop: currentStop,
        waypoints: [],
        totalPendingCount: 1,
        windowStopCount: 1,
      }
    }

    // Identificar a posição da entrega atual na sequência planejada da rota do servidor
    const currentIndex = currentRouteOrders.findIndex((o) => o.id === activeOrder.id)
    const subsequentOrders =
      currentIndex >= 0
        ? currentRouteOrders.slice(currentIndex + 1)
        : currentRouteOrders.filter((o) => o.id !== activeOrder.id)

    // Filtrar estritamente as paradas subsequentes que ainda estão pendentes
    const pendingSubsequent = subsequentOrders.filter(
      (o) =>
        o.status !== 'delivered' &&
        o.status !== 'cancelled' &&
        o.status !== 'client_absent' &&
        o.status !== 'address_error',
    )

    // Se não há paradas subsequentes pendentes, o trajeto é apenas a parada atual
    if (pendingSubsequent.length === 0) {
      return {
        finalDestination: currentStop,
        firstStop: currentStop,
        waypoints: [],
        totalPendingCount: 1,
        windowStopCount: 1,
      }
    }

    // Montar a lista completa de paradas pendentes da janela:
    // [0]: Parada atual
    // [1..N]: Paradas subsequentes
    // Limite máximo do Google Maps: 1 destino final + até 9 waypoints = até 10 paradas por trecho
    const allPendingStops = [activeOrder, ...pendingSubsequent]
    const windowSlice = allPendingStops.slice(0, 10)

    // O destino final do trecho no Maps é a ÚLTIMA parada da janela
    const lastOrderInWindow = windowSlice[windowSlice.length - 1]
    const finalDestination = extractStopData(lastOrderInWindow)

    // Os waypoints intermediários do Maps são todas as paradas da janela ANTES da última,
    // começando OBRIGATORIAMENTE pela parada ATUAL (índice 0), seguida pelas próximas na ordem canônica.
    const intermediateOrders = windowSlice.slice(0, windowSlice.length - 1)
    const waypoints = intermediateOrders.map((o) => {
      const stop = extractStopData(o)
      return {
        lat: stop.lat,
        lng: stop.lng,
        address: stop.address,
        label: stop.name,
      }
    })

    return {
      finalDestination,
      firstStop: currentStop,
      waypoints,
      totalPendingCount: allPendingStops.length,
      windowStopCount: windowSlice.length,
    }
  }

  // Navegação externa oficial (Google Maps com rota otimizada e paradas seguintes em janela deslizante)
  const openExternalNavigation = (
    address: string,
    lat?: number | string | null,
    lng?: number | string | null,
    label = 'Destino',
    activeOrderForWaypoints?: OrderRecord | null,
  ) => {
    const parsedLat =
      lat !== undefined && lat !== null && lat !== '' && !isNaN(Number(lat))
        ? Number(lat)
        : undefined
    const parsedLng =
      lng !== undefined && lng !== null && lng !== '' && !isNaN(Number(lng))
        ? Number(lng)
        : undefined

    // Se temos um pedido ativo de entrega, constrói a janela deslizante multi-parada
    // onde o destination é a última parada pendente da janela e a parada atual é o 1º waypoint
    const navWindow = buildSlidingWindowNavigationForOrder(
      activeOrderForWaypoints || currentActiveDelivery || null,
    )

    if (navWindow && navWindow.waypoints.length > 0) {
      // Caso multi-parada: o destination é a última parada do trecho, e a parada atual
      // é a primeira da lista de waypoints do Google Maps
      setNavigationTarget({
        name: navWindow.finalDestination.name,
        address: navWindow.finalDestination.address,
        lat: navWindow.finalDestination.lat,
        lng: navWindow.finalDestination.lng,
        currentStopName: navWindow.firstStop.name,
        currentStopAddress: navWindow.firstStop.address,
        waypoints: navWindow.waypoints,
        totalRemainingStops: navWindow.totalPendingCount,
        currentWindowStopCount: navWindow.windowStopCount,
      })
    } else {
      // Caso de destino único (retorno à base, redirecionamento ou última entrega da rota)
      setNavigationTarget({
        name: label,
        address,
        lat: parsedLat,
        lng: parsedLng,
        currentStopName: label,
        currentStopAddress: address,
        waypoints: [],
        totalRemainingStops: navWindow?.totalPendingCount || 1,
        currentWindowStopCount: 1,
      })
    }

    setIsNavigationChoiceOpen(true)
  }

  // Ação: "Marcar endereço correto no local (GPS)"
  // NOVA REGRA pin_entregador:
  // (1) Ao marcar o endereço, o entregador SEMPRE corrige o pin do cliente, independente de distância.
  // (2) Se o desvio for de ATÉ 500m (<= 500m): aplicar a correção AUTOMATICAMENTE no cadastro — pin novo +
  //     endereço completo via reverseGeocodeCoordinates (preservando número se o reverso não retornar),
  //     sem criar card e sem aprovação; toast de confirmação ("Endereço do cliente atualizado"); registrar
  //     na audit_trail com autor = entregador, motivo "correção automática de pin pelo entregador", antes/depois.
  // (3) Se o desvio for ACIMA de 500m (> 500m): manter fluxo com card pendente em address_alerts para aprovação,
  //     com endereço completo do GPS no card e aviso de precisão.
  // (4) Remoção da tranca anti-falso-positivo antiga (bloqueio <50m).
  // (5) Recálculo de km e combustível segue automático pelo hook customers_recalc_orders_km.
  // (6) NÃO alterar saldos.
  const handleMarkCorrectAddress = async (order: OrderRecord) => {
    const customer = order.expand?.customer_id
    if (!customer?.id) {
      toast.error('Dados do cliente não disponíveis para marcação de endereço.')
      return
    }

    if (!user?.id) {
      toast.error('Entregador não autenticado.')
      return
    }

    if (isSubmittingPin) return

    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      toast.error('GPS não suportado neste navegador/aparelho.')
      return
    }

    setIsSubmittingPin(true)
    const toastId = toast.loading('Capturando coordenada precisa do GPS no local...')

    try {
      // 1. Captura do GPS via navigator.geolocation.getCurrentPosition
      const position = await new Promise<GeolocationPosition>((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(resolve, reject, {
          enableHighAccuracy: true,
          timeout: 15000,
          maximumAge: 0,
        })
      })

      const courierLat = position.coords.latitude
      const courierLng = position.coords.longitude
      const accuracy = Math.round(position.coords.accuracy || 0)

      // 2. Calcular distance_meters entre o pin cadastrado do cliente e o GPS capturado
      let distanceMeters: number | undefined
      const hasCustomerCoords =
        customer.lat !== undefined &&
        customer.lat !== null &&
        customer.lng !== undefined &&
        customer.lng !== null &&
        !isNaN(Number(customer.lat)) &&
        !isNaN(Number(customer.lng)) &&
        (Number(customer.lat) !== 0 || Number(customer.lng) !== 0)

      if (hasCustomerCoords) {
        distanceMeters = Math.round(
          haversineDistanceMeters(
            Number(customer.lat),
            Number(customer.lng),
            courierLat,
            courierLng,
          ),
        )
      }

      // 3. Executar reverseGeocodeCoordinates sobre a coordenada marcada pelo entregador
      // Obtém o endereço completo real do ponto GPS (street, number, neighborhood, city, state, postalCode)
      let geocodedAddress: any = null
      try {
        geocodedAddress = await reverseGeocodeCoordinates(courierLat, courierLng, {
          timeoutMs: 7000,
          toleranceMeters: 25,
        })
      } catch (geoErr) {
        console.warn('[CourierApp] Falha na geocodificação reversa do ponto GPS:', geoErr)
      }

      // Extrair número atual do cadastro do cliente caso o reverso não traga número (fallback)
      const currentNumberMatch = (customer.address || '').match(
        /(?:,\s*|\s+nº\s*|\s+n°\s*|\s+num\s*|\s+N\s*)(\d+[\w\s\-/]*?)(?=\s*[,-]|\s*$)/i,
      )
      const fallbackNumber =
        (currentNumberMatch && currentNumberMatch[1]?.trim()) || (customer as any).number || ''

      const resolvedStreet =
        geocodedAddress?.street ||
        geocodedAddress?.streetAndNumber?.split(',')[0]?.trim() ||
        customer.street ||
        ''
      const resolvedNumber = geocodedAddress?.number || fallbackNumber
      const resolvedNeighborhood = geocodedAddress?.neighborhood || customer.neighborhood || ''
      const resolvedCity = geocodedAddress?.city || customer.city || ''
      const resolvedState = geocodedAddress?.state || customer.state || ''
      const resolvedPostalCode = geocodedAddress?.postalCode || customer.postal_code || ''

      // Montar string de endereço formatado completo para suggested_address.address
      let resolvedAddressString = ''
      if (resolvedStreet) {
        resolvedAddressString = resolvedStreet
        if (resolvedNumber) resolvedAddressString += `, ${resolvedNumber}`
        if (resolvedNeighborhood) resolvedAddressString += ` - ${resolvedNeighborhood}`
        if (resolvedCity) {
          resolvedAddressString += `, ${resolvedCity}`
          if (resolvedState) resolvedAddressString += ` - ${resolvedState}`
        }
        if (resolvedPostalCode) resolvedAddressString += `, ${resolvedPostalCode}`
      } else if (geocodedAddress?.formattedAddress) {
        resolvedAddressString = geocodedAddress.formattedAddress
      } else {
        resolvedAddressString = customer.address || ''
      }

      const suggestedAddressPayload = {
        address: resolvedAddressString,
        street: resolvedStreet,
        number: resolvedNumber,
        neighborhood: resolvedNeighborhood,
        city: resolvedCity,
        state: resolvedState,
        postal_code: resolvedPostalCode,
        lat: courierLat,
        lng: courierLng,
        accuracy_meters: accuracy,
        source: geocodedAddress?.source || 'gps_reverse',
      }

      // DECISÃO PELA NOVA REGRA:
      // Se distanceMeters for indefinido (cliente sem coordenadas) ou <= 500m:
      // Correção AUTOMÁTICA no cadastro (sem criar card e sem aprovação).
      // Se distanceMeters > 500m:
      // Cria card pendente em address_alerts para aprovação do vendedor/admin.
      const isAutoCorrection = distanceMeters === undefined || distanceMeters <= 500

      if (isAutoCorrection) {
        // Fluxo (2): Correção automática no cadastro (apenas tolerado <=500m)
        await deliveryService.applyAddressCorrectionAutomatic({
          customerId: customer.id,
          currentCustomer: customer,
          courierUser: {
            id: user.id,
            name: user.name,
            email: user.email,
          },
          suggestedAddress: suggestedAddressPayload,
          distanceMeters,
        })

        toast.dismiss(toastId)
        toast.success('Endereço do cliente atualizado', {
          description: `Pin e endereço corrigidos automaticamente no cadastro (desvio: ${distanceMeters !== undefined ? `${distanceMeters}m` : 'novo pin'}, precisão: ~${accuracy}m).`,
          duration: 5000,
        })

        // Recarregar pedidos para refletir coordenadas e endereço atualizados
        await loadCourierOrders({ force: true })
      } else {
        // Fluxo (3): Desvio > 500m — Card pendente em address_alerts para aprovação
        // Checagem prévia de duplicidade de card pendente
        const existingAlert = await deliveryService.getPendingAlertForCustomer(customer.id)
        if (existingAlert) {
          toast.dismiss(toastId)
          toast.info('Este cliente já possui uma marcação pendente de revisão na central.', {
            description: 'Aguarde o vendedor ou administrador avaliar o endereço.',
            duration: 5000,
          })
          setIsSubmittingPin(false)
          return
        }

        const currentAddressJson = {
          address: customer.address || '',
          street: customer.street || '',
          number: customer.number || '',
          neighborhood: customer.neighborhood || '',
          city: customer.city || '',
          state: customer.state || '',
          postal_code: customer.postal_code || '',
          lat: customer.lat ?? null,
          lng: customer.lng ?? null,
        }

        const companyId = order.empresa_id || customer.empresa_id || undefined
        const isRedir = Boolean(
          order.is_redirected ||
          order.redirection_status === 'completed' ||
          order.redirection_status === 'initiated' ||
          (order as any).redirection_status === 'in_progress' ||
          order.redirection_new_address ||
          order.redirection_point_a_lat,
        )
        if (isRedir) {
          toast.dismiss(toastId)
          toast.info(
            'Entrega redirecionada: endereço e coordenadas já aprovados pelo fluxo de redirecionamento.',
          )
          setIsSubmittingPin(false)
          return
        }

        await deliveryService.createAddressAlert({
          company: companyId,
          customer: customer.id,
          current_address: currentAddressJson,
          suggested_address: suggestedAddressPayload,
          origin: 'pin_entregador',
          distance_meters: distanceMeters,
          notes: `Marcado no local pelo entregador ${user.name || user.email} com desvio de ${distanceMeters}m (>500m, requer aprovação da central). Precisão GPS: ~${accuracy}m. Endereço obtido via GPS reverso: ${resolvedAddressString}`,
          order_id: order.id,
          tracking_code: order.tracking_code,
          is_redirected: isRedir,
        })

        toast.dismiss(toastId)
        toast.success('Marcação enviada para revisão!', {
          description: `Desvio de ${distanceMeters}m (>500m). Enviado para a caixa de Endereços Suspeitos para aprovação da central.`,
          duration: 6000,
        })
      }
    } catch (err: any) {
      toast.dismiss(toastId)
      console.error('[CourierApp] Erro ao marcar endereço do cliente:', err)

      if (err?.code === 1 /* PERMISSION_DENIED */) {
        toast.error('Permissão de GPS negada', {
          description:
            'Habilite a localização nas configurações do navegador/iPhone para marcar o local.',
          duration: 6000,
        })
        setIsIPhoneGuideOpen(true)
      } else if (err?.code === 3 /* TIMEOUT */) {
        toast.error('Tempo esgotado ao buscar GPS', {
          description:
            'Sinal fraco ou indisponível no momento. Tente novamente com visão aberta do céu.',
          duration: 5000,
        })
      } else if (err?.code === 2 /* POSITION_UNAVAILABLE */) {
        toast.error('Posição GPS indisponível', {
          description: 'Verifique se o serviço de localização está ativado no aparelho.',
          duration: 5000,
        })
      } else {
        toast.error('Não foi possível registrar o endereço', {
          description: err?.message || 'Tente novamente em instantes.',
          duration: 5000,
        })
      }
    } finally {
      setIsSubmittingPin(false)
    }
  }

  // Ação "Iniciar Entrega" do cliente atual (marca em andamento se ainda não estiver e abre GPS / Como Chegar)
  // REGRA ESTRITA DE ORDEM: Apenas a primeira parada não entregue da rota (#1 pendente)
  // pode liberar navegação e início de entrega. Pedidos subsequentes ficam travados com "Aguarde, parada #N".
  const handleStartDelivery = async (order: OrderRecord) => {
    if (!currentActiveDelivery || order.id !== currentActiveDelivery.id) {
      const targetSeq = order.sequence ?? activeDeliveries.findIndex((d) => d.id === order.id) + 1
      toast.warning(
        `Aguarde, parada #${targetSeq}. Siga a ordem da rota: conclua primeiro a entrega de ${currentActiveDelivery?.expand?.customer_id?.name || 'Parada #1'}.`,
        {
          duration: 5000,
        },
      )
      return
    }

    const cust = order.expand?.customer_id

    // Exibe o ponto de referência em destaque sonoro/toast antes de abrir o mapa
    if (cust?.reference_point) {
      toast.info(`📍 Ponto de Referência: "${cust.reference_point}"`, {
        description: cust.plus_code
          ? `Plus Code: ${cust.plus_code}`
          : 'Confira os detalhes na chegada ao local.',
        duration: 7000,
      })
    }

    try {
      if (order.status !== 'in_transit') {
        await deliveryService.updateOrder(order.id, {
          status: 'in_transit',
          courier_id: user?.id,
          estimated_arrival: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
        })
        await loadCourierOrders()
      }
      toast.success(`Navegação iniciada para ${cust?.name || 'o cliente'}!`)
      // Abrir navegação inteligente (Google Maps com rota otimizada e paradas seguintes)
      // Prioriza coordenadas do pin cadastrado no cliente; fallback para coordenadas do pedido
      const targetLat =
        cust?.lat !== undefined && cust?.lat !== null && !isNaN(Number(cust.lat))
          ? cust.lat
          : order.end_address_lat
      const targetLng =
        cust?.lng !== undefined && cust?.lng !== null && !isNaN(Number(cust.lng))
          ? cust.lng
          : order.end_address_lng
      const targetAddress =
        cust?.address ||
        (cust?.street
          ? `${cust.street}${cust.complement ? `, ${cust.complement}` : ''} - ${cust.neighborhood || cust.city || ''}`
          : order.end_address_text || '')

      openExternalNavigation(
        targetAddress,
        targetLat,
        targetLng,
        cust?.name || order.end_address_name || 'Cliente',
      )
    } catch {
      toast.error('Erro ao iniciar entrega.')
    }
  }

  // Ação: Retornar à Base (abre navegação para a base com Google Maps - destino único)
  const handleNavigateToBase = () => {
    // BLINDAGEM: o retorno à base NUNCA pode apontar para um cliente.
    // Se a base não tiver coordenada válida, avisa em vez de mandar o entregador
    // para o endereço de uma entrega (era o que acontecia ao herdar end_address_*).
    const latBase = baseCoordinates.lat
    const lngBase = baseCoordinates.lng
    const baseValida =
      typeof latBase === 'number' &&
      typeof lngBase === 'number' &&
      !isNaN(latBase) &&
      !isNaN(lngBase) &&
      (Math.abs(latBase) > 0.000001 || Math.abs(lngBase) > 0.000001)

    if (!baseValida) {
      toast.error('Não foi possível localizar a base nesta rota. Avise a operação.', {
        duration: 8000,
      })
      return
    }

    toast.info(`Navegando de volta para a base: ${baseCoordinates.name}`)
    setNavigationTarget({
      name: baseCoordinates.name,
      address: baseCoordinates.address,
      lat: latBase,
      lng: lngBase,
      currentStopName: baseCoordinates.name,
      currentStopAddress: baseCoordinates.address,
      waypoints: [],
      totalRemainingStops: 1,
      currentWindowStopCount: 1,
    })
    setIsNavigationChoiceOpen(true)
  }

  // Ação: Finalizar Rota Inteira na Chegada à Base (manual ou automático por geofence)
  // ITEM 3: SEM odômetro nem fotos. KM oficial = telemetria mapeada na rua reconciliada com viário.
  const handleFinishFullRoute = async (isAutomatic = false) => {
    if (!user?.id) {
      if (!isAutomatic) toast.error('Entregador não autenticado.')
      return
    }

    if (currentRouteOrders.length === 0) {
      if (!isAutomatic) toast.info('Nenhuma rota ativa pendente de encerramento.')
      return
    }

    if (isFinishingRoute || isAutoFinishingRouteRef.current) return
    isAutoFinishingRouteRef.current = true
    setIsFinishingRoute(true)

    try {
      const orderIdsToFinish = currentRouteOrders.map((o) => o.id)
      const currentBatchKey = currentRouteOrders[0]?.route_batch_key || ''

      // Forçar offlineTelemetryBuffer.flush() antes de finalizar rota sem travar o fechamento (com timeout de 4s)
      setIsFlushingBuffer(true)
      isFlushingBufferRef.current = true
      try {
        await Promise.race([
          offlineTelemetryBuffer.flush(user.id),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('timeout_flush_buffer')), 4000),
          ),
        ])
      } catch (eF) {
        console.warn('[CourierApp] Tentativa inicial de flush antes de finalizar:', eF)
      } finally {
        setIsFlushingBuffer(false)
        isFlushingBufferRef.current = false
      }

      const hasCoordinates =
        currentCourierLocation &&
        typeof currentCourierLocation.lat === 'number' &&
        typeof currentCourierLocation.lng === 'number'

      const originType = isAutomatic
        ? 'geofence_automatico'
        : hasCoordinates
          ? 'manual_com_gps'
          : 'manual_sem_gps'

      console.log('[CourierApp] Finalizando rota...', {
        courierId: user.id,
        orderIdsCount: orderIdsToFinish.length,
        batchKey: currentBatchKey,
        originType,
        hasCoordinates,
        distanceToBaseMeters,
      })

      // Timeout defensivo de 12s para garantir que nunca fique preso em spinner infinito
      const finishPromise = deliveryService.finishCourierRoute(
        user.id,
        orderIdsToFinish,
        undefined,
        currentBatchKey,
        {
          origin: originType,
          latitude: hasCoordinates ? currentCourierLocation!.lat : null,
          longitude: hasCoordinates ? currentCourierLocation!.lng : null,
          distanceToBaseMeters: distanceToBaseMeters ?? null,
        },
      )
      const finishTimeout = new Promise<never>((_, reject) =>
        setTimeout(
          () =>
            reject(
              new Error(
                'Tempo limite de conexão excedido ao finalizar rota. Verifique sua rede e tente novamente.',
              ),
            ),
          12000,
        ),
      )

      const finishResult = await Promise.race([finishPromise, finishTimeout])

      if (finishResult.pendingPingsRemaining && finishResult.pendingPingsRemaining > 0) {
        toast.warning(
          `Aviso: ${finishResult.pendingPingsRemaining} pontos de GPS ficaram salvos no celular e serão sincronizados assim que tiver sinal estável.`,
          { duration: 8000 },
        )
      }

      if (isAutomatic) {
        toast.success(
          '🏁 Você chegou à base! Rota finalizada automaticamente. Telemetria real computada com sucesso.',
          {
            duration: 6000,
          },
        )
      } else {
        toast.success(
          '🏁 Rota finalizada com sucesso na base! Telemetria apurada e você já está liberado para a próxima rota.',
          {
            duration: 5000,
          },
        )
      }

      setIsFinishRouteModalOpen(false)
      baseGeofenceHitCountRef.current = 0
      await loadCourierOrders({ force: true })
      await loadFuelAndAccountData({ force: true })
    } catch (err: any) {
      console.error('[CourierApp] Erro ao finalizar rota inteira:', err)
      const rawMsg = err?.data?.message || err?.message || ''
      const fieldData = err?.data?.data ? JSON.stringify(err.data.data) : ''
      const combined = `${rawMsg} ${fieldData}`

      // Notificar erro real em ambos os casos (manual ou automático) para não silenciar falhas
      const divergenciaServidor =
        combined.includes('sem desfecho') ||
        combined.includes('paradas pendentes') ||
        combined.includes('Conclua ou registre') ||
        combined.includes('Conclua o desfecho')

      if (divergenciaServidor) {
        // O app e o servidor discordam sobre o desfecho das paradas.
        // Causa típica: entregador marcou a entrega offline e o status nunca subiu.
        // Ação: forçar recarga do servidor (fonte da verdade), descartar o cache local
        // e abrir a lista real de pendências — em vez de insistir num botão que falha.
        try {
          await offlineRouteStorage.clearRouteCache(user.id)
        } catch (eCache) {
          console.warn('[CourierApp] Falha ao limpar cache local de rota:', eCache)
        }
        try {
          await loadCourierOrders({ force: true })
        } catch (eReload) {
          console.warn('[CourierApp] Falha ao recarregar pedidos do servidor:', eReload)
        }
        toast.error(
          'O servidor ainda tem paradas sem desfecho nesta rota. Recarreguei a lista real: conclua ou marque como Não Atendido as que aparecerem em aberto.',
          { duration: 12000 },
        )
      } else if (combined.includes('geolocalização') || combined.includes('GPS')) {
        toast.error('GPS instável. Toque em "Finalizar Manualmente" para concluir a rota.', {
          duration: 7000,
        })
      } else if (rawMsg) {
        toast.error(`Falha ao finalizar rota: ${rawMsg}`, { duration: 7000 })
      } else {
        toast.error('Falha ao finalizar rota. Verifique sua conexão e tente novamente.', {
          duration: 7000,
        })
      }
    } finally {
      setIsFinishingRoute(false)
      isAutoFinishingRouteRef.current = false
    }
  }

  // AUTO-FINALIZAÇÃO POR GEOFENCE:
  // Se está na etapa de retorno à base (todas as entregas feitas) e o entregador chega à base
  // (raio <= 150m confirmado em 2 leituras consecutivas para evitar falsos positivos por imprecisão de GPS)
  useEffect(() => {
    if (!isReturningToBase) {
      baseGeofenceHitCountRef.current = 0
      return
    }

    if (distanceToBaseMeters === null) return

    const GEOFENCE_BASE_RADIUS_METERS = 150

    if (distanceToBaseMeters <= GEOFENCE_BASE_RADIUS_METERS) {
      baseGeofenceHitCountRef.current += 1
      if (
        baseGeofenceHitCountRef.current >= 2 &&
        !isAutoFinishingRouteRef.current &&
        !isFinishingRoute
      ) {
        handleFinishFullRoute(true)
      }
    } else {
      // Se estiver mais longe que 200m, reinicia a contagem de proximidade
      if (distanceToBaseMeters > 200) {
        baseGeofenceHitCountRef.current = 0
      }
    }
  }, [isReturningToBase, distanceToBaseMeters, isFinishingRoute])

  return (
    <div className="min-h-screen bg-white text-[#002855] flex flex-col pb-20 md:pb-6 font-sans">
      <Header />
      <main className="flex-1 max-w-xl mx-auto w-full p-4 space-y-4">
        {/* CABEÇALHO LIMPO DA ROTA COM STATUS DE GPS E CONECTIVIDADE */}
        <div className="rounded-2xl border border-[#1E2B58] bg-[#0E1738] p-4 shadow-xl">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                App do Entregador
              </span>
              <h1 className="font-heading text-lg font-black text-white truncate">Minha Rota</h1>
            </div>

            <div className="flex items-center gap-2">
              {gpsStatus === 'active' && isOnline ? (
                <div className="flex items-center gap-2">
                  <span className="relative flex h-2.5 w-2.5">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                    <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-emerald-500" />
                  </span>
                  <span className="text-xs font-semibold text-emerald-400">GPS Ativo</span>
                </div>
              ) : gpsFailureDetail === 'background_permission_missing' ? (
                <div className="flex items-center gap-1.5">
                  <span className="relative flex h-2.5 w-2.5">
                    <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-rose-500 animate-ping" />
                  </span>
                  <span className="text-xs font-semibold text-rose-400 truncate max-w-[170px] sm:max-w-none">
                    Permissão insuficiente para segundo plano
                  </span>
                  <button
                    type="button"
                    onClick={() => setIsBackgroundPermissionModalOpen(true)}
                    className="ml-1 text-[11px] font-bold text-rose-300 underline hover:text-white whitespace-nowrap"
                  >
                    Liberar
                  </button>
                </div>
              ) : gpsFailureDetail === 'permission_denied' ? (
                <div className="flex items-center gap-1.5">
                  <span className="relative flex h-2.5 w-2.5">
                    <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-rose-500" />
                  </span>
                  <span className="text-xs font-semibold text-rose-400 truncate max-w-[170px] sm:max-w-none">
                    Permissão Negada
                  </span>
                  <button
                    type="button"
                    onClick={() => setIsIPhoneGuideOpen(true)}
                    className="ml-1 text-[11px] font-bold text-rose-300 underline hover:text-white"
                  >
                    Como liberar
                  </button>
                </div>
              ) : !isOnline ? (
                <div className="flex items-center gap-2">
                  <span className="relative flex h-2.5 w-2.5">
                    <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-amber-500 animate-pulse" />
                  </span>
                  <span className="text-xs font-semibold text-amber-400">Modo Offline</span>
                </div>
              ) : gpsFailureDetail === 'weak_signal' ||
                gpsFailureDetail === 'position_unavailable' ? (
                <div className="flex items-center gap-2">
                  <span className="relative flex h-2.5 w-2.5">
                    <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-amber-500 animate-pulse" />
                  </span>
                  <span className="text-xs font-semibold text-amber-400">
                    Sinal GPS fraco — tentando novamente...
                  </span>
                </div>
              ) : gpsFailureDetail === 'unsupported' ? (
                <div className="flex items-center gap-2">
                  <span className="relative flex h-2.5 w-2.5">
                    <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-rose-500" />
                  </span>
                  <span className="text-xs font-semibold text-rose-400">GPS Desligado</span>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <span className="relative flex h-2.5 w-2.5">
                    <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-amber-500" />
                  </span>
                  <span className="text-xs font-semibold text-amber-400">Aguardando Sinal</span>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* MACROS DE OCORRÊNCIA DE 1 CLIQUE (Item O) */}
        {/* Barra com 4 botões de motivo de ocorrência (1 Clique) — SEM EMOJIS, TEXTO EM MAIÚSCULAS */}
        <div className="rounded-2xl border border-slate-200 bg-white p-3 shadow-md">
          <div className="flex items-center justify-between pb-2 mb-2 border-b border-slate-100">
            <span className="text-[11px] font-bold text-slate-700 uppercase tracking-wider flex items-center gap-1.5">
              SINALIZAR OCORRÊNCIA (1 CLIQUE)
            </span>
            <span className="text-[10px] text-slate-400 font-medium">Geolocalizado no lote</span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <button
              type="button"
              disabled={isSubmittingMacro !== null}
              onClick={() => handleSendMacroOccurrence('rua_bloqueada', 'RUA BLOQUEADA')}
              className="flex flex-col items-center justify-center p-2.5 rounded-xl border border-rose-300 bg-rose-50 hover:bg-rose-100 active:scale-95 transition text-slate-800 disabled:opacity-50 text-center min-h-[52px]"
            >
              <span className="text-[11px] font-bold leading-tight">RUA BLOQUEADA</span>
            </button>
            <button
              type="button"
              disabled={isSubmittingMacro !== null}
              onClick={() => handleSendMacroOccurrence('area_de_risco', 'ÁREA DE RISCO')}
              className="flex flex-col items-center justify-center p-2.5 rounded-xl border border-amber-300 bg-amber-50 hover:bg-amber-100 active:scale-95 transition text-slate-800 disabled:opacity-50 text-center min-h-[52px]"
            >
              <span className="text-[11px] font-bold leading-tight">ÁREA DE RISCO</span>
            </button>
            <button
              type="button"
              disabled={isSubmittingMacro !== null}
              onClick={() => handleSendMacroOccurrence('alagamento', 'ALAGAMENTO')}
              className="flex flex-col items-center justify-center p-2.5 rounded-xl border border-sky-300 bg-sky-50 hover:bg-sky-100 active:scale-95 transition text-slate-800 disabled:opacity-50 text-center min-h-[52px]"
            >
              <span className="text-[11px] font-bold leading-tight">ALAGAMENTO</span>
            </button>
            <button
              type="button"
              disabled={isSubmittingMacro !== null}
              onClick={() =>
                handleSendMacroOccurrence('retorno_mais_rapido', 'RETORNO MAIS RÁPIDO')
              }
              className="flex flex-col items-center justify-center p-2.5 rounded-xl border border-emerald-300 bg-emerald-50 hover:bg-emerald-100 active:scale-95 transition text-slate-800 disabled:opacity-50 text-center min-h-[52px]"
            >
              <span className="text-[11px] font-bold leading-tight">RETORNO MAIS RÁPIDO</span>
            </button>
          </div>
        </div>

        {/* BANNER DE ROTA ATIVA EM ANDAMENTO IMPEDINDO NOVO INÍCIO */}
        {hasActiveStartedRoute && queuedOrders.length > 0 && (
          <div className="rounded-xl border border-blue-500/50 bg-blue-950/70 p-3.5 space-y-1.5 text-xs text-blue-200 shadow-xl">
            <div className="flex items-start gap-2.5">
              <span className="text-xl shrink-0">ℹ️</span>
              <div className="min-w-0">
                <p className="font-bold text-white text-xs">Você tem uma rota ativa em andamento</p>
                <p className="text-[11px] text-blue-200/90 leading-relaxed">
                  Finalize todas as entregas atuais e encerre a rota na base para liberar as{' '}
                  <strong>{queuedOrders.length} entrega(s) em espera na fila</strong>.
                </p>
              </div>
            </div>
          </div>
        )}

        {/* BANNER DE AVISO DE RESEQUENCIAMENTO COM RETRY / INSTABILIDADE */}
        {resequenceFailureBanner && (
          <div className="rounded-xl border border-amber-500/60 bg-amber-950/70 p-3.5 space-y-2 text-xs text-amber-200 shadow-xl">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-2.5 min-w-0">
                <span className="text-xl shrink-0 mt-0.5">⚠️</span>
                <div className="min-w-0">
                  <p className="font-bold text-white text-xs">
                    Sincronização de Rota com Proteção Ativa
                  </p>
                  <p className="text-[11px] text-amber-200/90 mt-0.5 leading-relaxed">
                    {resequenceFailureBanner.message}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setResequenceFailureBanner(null)}
                className="text-amber-400 hover:text-white p-1 text-sm font-bold shrink-0"
                title="Fechar aviso"
              >
                ✕
              </button>
            </div>
          </div>
        )}

        {/* INDICADOR VISUAL DESTACADO: MODO OFFLINE COM DADOS EM CACHE LOCAL */}
        {(!isOnline || isServingFromOfflineCache) && (
          <div className="rounded-xl border border-amber-500/50 bg-gradient-to-r from-amber-950/80 to-amber-900/50 p-3.5 space-y-2 text-xs text-amber-200 shadow-xl">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-2.5 min-w-0">
                <div className="p-1.5 rounded-lg bg-amber-500/20 text-amber-400 shrink-0 mt-0.5">
                  <WifiOff className="h-4 w-4" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <Badge className="bg-amber-500 text-slate-950 text-[10px] font-black uppercase px-2 py-0.5">
                      Modo Offline Ativo
                    </Badge>
                    {isServingFromOfflineCache && (
                      <span className="text-[10px] font-mono font-semibold text-amber-300 flex items-center gap-1">
                        <Database className="h-3 w-3" /> Rota Salva no Aparelho
                      </span>
                    )}
                  </div>
                  <p className="font-bold text-white text-xs mt-1">
                    Sem conexão com a internet. Rota do dia aberta via cache local.
                  </p>
                  <p className="text-[11px] text-amber-200/90 mt-0.5 leading-relaxed">
                    Você pode consultar clientes, endereços, telefones e abrir navegação no Google
                    Maps normalmente. Posições de GPS e ações serão sincronizadas automaticamente
                    assim que o sinal voltar.
                  </p>
                  {offlineCacheSavedAt && (
                    <p className="text-[10px] text-amber-300/70 mt-1 font-mono">
                      Última atualização da rota:{' '}
                      {new Date(offlineCacheSavedAt).toLocaleTimeString('pt-BR', {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </p>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* AVISO PERSISTENTE E AMIGÁVEL: DETECÇÃO DE SINAL CAÍDO OU PINGS PARADOS > 2 MINUTOS EM ROTA ATIVA */}
        {hasActiveStartedRoute && minutesSinceLastPing >= 2 && (
          <div className="rounded-xl border-2 border-rose-500 bg-rose-950/80 p-4 space-y-3 text-xs text-rose-100 shadow-2xl animate-pulse">
            <div className="flex items-start gap-3">
              <AlertTriangle className="h-6 w-6 text-rose-400 shrink-0 mt-0.5" />
              <div className="min-w-0 flex-1">
                <p className="font-bold text-white text-sm leading-snug">
                  Atenção: Sinal de GPS parado há {minutesSinceLastPing} min
                </p>
                <p className="text-xs text-rose-200/90 mt-1 leading-relaxed">
                  Seus pontos de GPS não estão chegando à Torre de Controle. Verifique se o GPS e a
                  internet estão ligados e reative o serviço.
                </p>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2 pt-1 border-t border-rose-500/30">
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  if (triggerImmediateGpsRef.current) {
                    triggerImmediateGpsRef.current()
                    toast.info('Reativando GPS e enviando posição atual...')
                  }
                  if (nativeGpsBridge.isNativeEnvironment()) {
                    const pbToken =
                      (deliveryService as any).getToken?.() || pb.authStore.token || ''
                    const pbBaseUrl = pb.baseUrl || window.location.origin
                    nativeGpsBridge.startTracking({
                      userId: user.id,
                      baseUrl: pbBaseUrl,
                      token: pbToken ? `Bearer ${pbToken}` : '',
                      minIntervalMs: 30000,
                      minDistanceMeters: 18,
                    })
                  }
                }}
                className="bg-rose-500 hover:bg-rose-600 text-white font-black text-xs h-9 px-4 rounded-xl flex items-center gap-1.5 shadow"
              >
                <RotateCcw className="h-4 w-4" />
                Reativar Rastreamento Agora
              </Button>
            </div>
          </div>
        )}

        {/* INDICADOR VISÍVEL DE BUFFER OFFLINE: aviso persistente quando há pontos aguardando sincronização */}
        {pendingBufferedPoints > 0 && (
          <div className="rounded-xl border border-amber-500/40 bg-amber-950/40 p-3.5 flex items-center justify-between gap-3 text-xs text-amber-200 shadow-lg animate-pulse">
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="text-lg shrink-0">📴</span>
              <div className="min-w-0">
                <p className="font-bold text-white text-xs">
                  {pendingBufferedPoints}{' '}
                  {pendingBufferedPoints === 1
                    ? 'ponto de trajeto salvo offline'
                    : 'pontos de trajeto salvos offline'}
                </p>
                <p className="text-[11px] text-amber-300/80 mt-0.5">
                  {!isOnline
                    ? 'Sem internet no momento. Sincronização automática assim que o sinal voltar.'
                    : 'Sincronizando pontos com a Torre de Controle...'}
                </p>
              </div>
            </div>
            {isFlushingBuffer && (
              <div className="h-5 w-5 border-2 border-amber-400 border-t-transparent animate-spin rounded-full shrink-0" />
            )}
          </div>
        )}

        {/* BANNER DISTINTO DE PERMISSÃO NEGADA */}
        {gpsFailureDetail === 'permission_denied' && (
          <div className="rounded-xl border border-rose-500/50 bg-rose-950/60 p-3.5 space-y-2.5 text-xs text-rose-200 shadow-xl">
            <div className="flex items-start justify-between gap-2.5">
              <div className="flex items-start gap-2.5 min-w-0">
                <span className="text-xl shrink-0 mt-0.5">🚫</span>
                <div className="min-w-0">
                  <p className="font-bold text-white text-xs">
                    Permissão de Localização Negada no Navegador
                  </p>
                  <p className="text-[11px] text-rose-300/90 mt-0.5 leading-relaxed">
                    O Safari/navegador está bloqueando o acesso ao GPS. A Torre de Controle não
                    consegue receber seus pontos e o cálculo de km rodado fica suspenso.
                  </p>
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2 pt-1 flex-wrap">
              <Button
                type="button"
                size="sm"
                onClick={() => setIsIPhoneGuideOpen(true)}
                className="bg-rose-600 hover:bg-rose-700 text-white font-bold text-xs h-9 px-3 rounded-lg flex items-center gap-1.5 shadow"
              >
                <Smartphone className="h-3.5 w-3.5" />
                Como liberar no iPhone
              </Button>

              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  if (triggerImmediateGpsRef.current) {
                    triggerImmediateGpsRef.current()
                  }
                }}
                className="border-rose-400/40 text-rose-200 hover:bg-rose-900/40 text-xs h-9 px-3 rounded-lg flex items-center gap-1.5"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Tentar novamente
              </Button>
            </div>
          </div>
        )}

        {/* BANNER DE SINAL FRACO / TIMEOUT (AMBAR, SEM MARCAR COMO GPS DESLIGADO) */}
        {gpsFailureDetail === 'weak_signal' || gpsFailureDetail === 'position_unavailable' ? (
          <div className="rounded-xl border border-amber-500/40 bg-amber-950/40 p-3.5 flex items-center justify-between gap-3 text-xs text-amber-200 shadow-lg">
            <div className="flex items-center gap-2.5 min-w-0">
              <Radio className="h-5 w-5 text-amber-400 shrink-0 animate-pulse" />
              <div className="min-w-0">
                <p className="font-bold text-white text-xs">
                  Sinal GPS fraco — tentando novamente em ciclo curto...
                </p>
                <p className="text-[11px] text-amber-300/80 mt-0.5">
                  Em áreas com prédios altos o sinal pode oscilar. Mantenha o aparelho próximo ao
                  suporte ou com visão aberta do céu.
                </p>
              </div>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                if (triggerImmediateGpsRef.current) {
                  triggerImmediateGpsRef.current()
                }
              }}
              className="border-amber-400/40 text-amber-200 hover:bg-amber-900/40 text-[11px] h-8 px-2 shrink-0"
            >
              Forçar Leitura
            </Button>
          </div>
        ) : null}

        {/* DICA DE TELA LIGADA / WAKE LOCK CASO NÃO SUPORTADO PELO BROWSER EM ROTA ATIVA */}
        {hasActiveStartedRoute && !wakeLockSupported && (
          <div className="rounded-xl border border-blue-500/30 bg-blue-950/40 p-3 flex items-start gap-2.5 text-xs text-blue-200">
            <Sun className="h-4 w-4 text-[#60A5FA] shrink-0 mt-0.5" />
            <p className="text-[11px] text-blue-300 leading-relaxed">
              <strong className="text-white font-semibold">Dica para iPhone:</strong> mantenha o app
              aberto com a tela ligada no suporte do veículo durante a entrega para evitar que o iOS
              suspenda o rastreamento.
            </p>
          </div>
        )}

        {/* AVISO DISCRETO DE FILA: quando há rota aguardando na fila */}
        {queuedOrders.length > 0 && (
          <div className="rounded-xl border border-blue-500/30 bg-blue-950/40 p-3 flex items-center gap-3 text-xs text-blue-200">
            <span className="flex h-7 w-7 items-center justify-center rounded-full bg-blue-500/20 text-[#60A5FA] shrink-0 font-bold">
              ℹ️
            </span>
            <div className="min-w-0 flex-1">
              <p className="font-semibold text-white">
                Você tem {queuedOrders.length}{' '}
                {queuedOrders.length === 1
                  ? 'entrega/rota aguardando na fila'
                  : 'entregas/rotas aguardando na fila'}
              </p>
              <p className="text-[11px] text-blue-300/80 mt-0.5">
                Será liberada automaticamente ao finalizar a rota atual na base.
              </p>
            </div>
          </div>
        )}

        {/* LOADING STATE */}
        {isLoading && (
          <div className="rounded-2xl border border-[#1E2B58] bg-[#0E1738] p-8 text-center text-slate-400">
            <div className="h-7 w-7 border-2 border-[#60A5FA] border-t-transparent animate-spin rounded-full mx-auto mb-2" />
            <p className="text-xs">Carregando clientes da rota...</p>
          </div>
        )}

        {/* CASO: TODAS AS ENTREGAS CONCLUÍDAS - RETORNO À BASE E FINALIZAÇÃO DA ROTA */}
        {/* Regra do Usuário: "O APP DO ENTREGADOR PRECISA FINALIZAR CADA ENTREGA E NO FINAL DA BASE PONTO DE CHEGADA ELE FINALIZA ROTA INTEIRA. ELE SÓ RECEBE UMA NOVA ROTA QUANDO FINALIZAR A ROTA ATUAL." */}
        {!isLoading && isReturningToBase && (
          <div className="rounded-2xl border-2 border-[#0052CC] bg-[#0E1738] p-5 shadow-2xl shadow-blue-950/40 space-y-4">
            <div className="flex items-start justify-between gap-3 border-b border-[#1E2B58] pb-4">
              <div className="flex items-center gap-3">
                <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-[#0052CC] to-[#1D4ED8] text-white shadow-brand">
                  <Navigation className="h-6 w-6" />
                </div>
                <div>
                  <Badge className="bg-[#0052CC] text-white text-[10px] font-black uppercase px-2 py-0.5">
                    Etapa Final da Rota
                  </Badge>
                  <h2 className="font-heading text-base font-bold text-white mt-1">
                    Retorne à Base de Origem
                  </h2>
                </div>
              </div>

              <div className="text-right">
                <span className="text-[10px] text-slate-400 block uppercase font-bold">Status</span>
                <span className="text-xs font-black text-amber-400">Em Trânsito à Base</span>
              </div>
            </div>

            {/* Informações da Base */}
            <div className="p-3.5 rounded-xl bg-[#0A1128] border border-[#1E2B58] space-y-2">
              <div className="flex items-start gap-2.5">
                <MapPin className="h-4 w-4 text-[#FF6B35] shrink-0 mt-0.5" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-bold text-white">{baseCoordinates.name}</p>
                    <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                      Geofence Ativo (150m)
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-400 mt-0.5 leading-relaxed">
                    {baseCoordinates.address}
                  </p>
                  {distanceToBaseMeters !== null && (
                    <p className="text-[11px] font-mono text-[#60A5FA] mt-1.5 font-semibold flex items-center gap-1.5">
                      <span className="inline-block w-2 h-2 rounded-full bg-emerald-400 animate-ping" />
                      Distância atual da base:{' '}
                      <span className="text-white font-bold">
                        {distanceToBaseMeters >= 1000
                          ? `${(distanceToBaseMeters / 1000).toFixed(1)} km`
                          : `${distanceToBaseMeters} metros`}
                      </span>
                    </p>
                  )}
                </div>
              </div>
            </div>

            {/* Informação da rota concluída com KM viário oficial */}
            <div className="p-3.5 rounded-2xl border border-emerald-500/30 bg-emerald-950/20 text-xs text-emerald-200 space-y-1">
              <span className="font-bold flex items-center gap-1.5 text-emerald-300">
                <CheckCircle className="h-4 w-4 text-emerald-400" />
                Todas as paradas foram concluídas!
              </span>
              <p className="text-[11px] text-slate-300 leading-relaxed">
                Todas as entregas do lote foram registradas (entregues ou não atendidas). Toque em{' '}
                <strong>Voltar para base</strong> para iniciar a perna de retorno oficial ou navegar
                pelo GPS. O encerramento ocorre automaticamente por geofence ao chegar à base.
              </p>
            </div>

            {/* Botões de Ação: Voltar para base & Finalizar Manualmente */}
            <div className="space-y-2 pt-1">
              <Button
                type="button"
                onClick={handleNavigateToBase}
                className="w-full h-12 bg-gradient-to-r from-[#0052CC] to-[#0066FF] hover:from-[#0047B3] hover:to-[#0052CC] text-white font-bold text-xs rounded-xl border border-blue-400/30 flex items-center justify-center gap-2 shadow-lg"
              >
                <Navigation className="h-4 w-4 text-[#60A5FA]" />
                <span>Voltar para base (Google Maps)</span>
              </Button>

              <Button
                type="button"
                onClick={() => handleFinishFullRoute(false)}
                disabled={isFinishingRoute}
                variant="outline"
                className="w-full h-12 border-2 border-emerald-500/60 bg-emerald-950/40 hover:bg-emerald-900/60 text-emerald-200 font-bold text-xs rounded-xl flex items-center justify-center gap-2 shadow-lg"
              >
                <CheckCircle className="h-4 w-4 text-emerald-400" />
                {isFinishingRoute
                  ? 'Finalizando Rota...'
                  : distanceToBaseMeters !== null && distanceToBaseMeters <= 150
                    ? 'Encerrar Rota Agora (Na Base)'
                    : 'Finalizar Manualmente (se geofence oscilar)'}
              </Button>
            </div>
          </div>
        )}

        {/* CASO: NENHUMA ENTREGA LIBERADA E NENHUMA ROTA AGUARDANDO RETORNO */}
        {!isLoading && activeDeliveries.length === 0 && !isReturningToBase && (
          <div className="rounded-2xl border border-dashed border-[#1E2B58] bg-[#0E1738]/60 p-8 text-center space-y-2">
            <div className="h-12 w-12 rounded-full bg-[#121E46] text-slate-400 flex items-center justify-center mx-auto mb-1">
              <CheckCircle className="h-6 w-6" />
            </div>
            <h3 className="font-heading text-sm font-bold text-white">
              Nenhuma rota liberada no momento
            </h3>
            <p className="text-xs text-slate-400 max-w-sm mx-auto">
              Quando o vendedor otimizar e liberar suas entregas pelo painel, a lista de clientes
              aparecerá aqui automaticamente em tempo real.
            </p>
          </div>
        )}

        {/* ============================================================== */}
        {/* ESTADO 1: ROTA NÃO INICIADA (AGUARDANDO ACEITAR ROTA)           */}
        {/* Apenas a listagem de clientes em ordem + Botão "Aceitar Rota" */}
        {/* ============================================================== */}
        {!isLoading && activeDeliveries.length > 0 && !isRouteStarted && (
          <div className="space-y-3">
            {/* Informações da rota planejada oficial */}
            <div className="p-3.5 rounded-2xl border border-[#1E2B58] bg-[#0E1738] space-y-1.5 text-xs shadow-md">
              <span className="font-bold text-white flex items-center gap-1.5 font-heading">
                <span>🛣️</span> Trajeto Viário Oficial Planejado
              </span>
              <p className="text-[11px] text-slate-400">
                O trajeto viário oficial das paradas é apurado pelo otimizador de rota. Toque em
                &quot;Aceitar Rota&quot; para iniciar as entregas.
              </p>
            </div>

            {/* Botão Principal Aceitar Rota (Bloqueado se faltar permissão de segundo plano no nativo) */}
            <Button
              type="button"
              onClick={() => {
                if (!hasBackgroundPermission) {
                  setIsBackgroundPermissionModalOpen(true)
                  return
                }
                handleOpenStartRouteModal()
              }}
              disabled={isStartingRoute}
              className={`w-full h-14 font-black text-sm uppercase tracking-wider rounded-2xl shadow-xl flex items-center justify-center gap-3 border transition ${
                !hasBackgroundPermission
                  ? 'bg-rose-950/70 border-rose-500 text-rose-300 hover:bg-rose-900/80 shadow-rose-950/50'
                  : 'bg-gradient-to-r from-emerald-500 to-emerald-600 hover:from-emerald-600 hover:to-emerald-700 text-slate-950 border-emerald-400/40 shadow-emerald-950/40'
              }`}
            >
              {!hasBackgroundPermission ? (
                <>
                  <AlertTriangle className="h-5 w-5 text-rose-400" />
                  <span>Liberar GPS Segundo Plano para Iniciar</span>
                </>
              ) : (
                <>
                  <Play className="h-5 w-5 fill-current" />
                  <span>{isStartingRoute ? 'Aceitando Rota...' : 'Aceitar Rota'}</span>
                </>
              )}
            </Button>

            <div className="flex items-center justify-between px-1 pt-1">
              <span className="text-xs font-bold font-heading uppercase text-slate-400">
                Sequência de Clientes ({activeDeliveries.length})
              </span>
              <span className="text-[11px] text-amber-400 font-semibold">
                Toque em &quot;Aceitar Rota&quot; para iniciar
              </span>
            </div>

            {/* Listagem simples de clientes na rota antes de iniciar */}
            <div className="space-y-2">
              {activeDeliveries.map((order, index) => {
                const customer = order.expand?.customer_id
                const stopNum = index + 1
                return (
                  <div
                    key={order.id}
                    className="p-3.5 rounded-xl border border-[#1E2B58] bg-[#0E1738] flex items-center gap-3 shadow-md"
                  >
                    <span className="flex h-7 w-7 items-center justify-center rounded-full bg-[#121E46] border border-[#1E2B58] text-white font-bold text-xs shrink-0 font-heading">
                      {stopNum}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-bold text-white truncate">
                        {customer?.name || 'Cliente'}
                      </p>
                      <p className="text-[11px] text-slate-400 truncate mt-0.5">
                        {customer?.street
                          ? `${customer.street}${customer.complement ? `, ${customer.complement}` : ''} - ${customer.neighborhood || customer.city || ''}`
                          : customer?.address || 'Endereço a confirmar'}
                      </p>
                      {customer?.reference_point && (
                        <div className="mt-1 inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-500/20 border border-amber-500/40 text-amber-300 text-[10px] font-bold">
                          <AlertTriangle className="h-3 w-3 shrink-0 text-amber-400" />
                          <span className="truncate max-w-[240px]">
                            Ref: {customer.reference_point}
                          </span>
                        </div>
                      )}
                      {customer?.plus_code && (
                        <span className="ml-1.5 text-[9px] font-mono text-blue-300 bg-blue-500/20 px-1 py-0.2 rounded border border-blue-400/30">
                          {customer.plus_code}
                        </span>
                      )}
                    </div>
                    <span className="text-[11px] font-mono font-bold text-[#60A5FA] shrink-0">
                      {order.tracking_code}
                    </span>
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {/* ============================================================== */}
        {/* ESTADO 2: ROTA ACEITA / INICIADA (EXECUÇÃO SEQUENCIAL ESTRITA)  */}
        {/* Cada cliente com "Iniciar Entrega" ou "Cancelar Entrega"       */}
        {/* Apenas o cliente 1 ativo; demais aguardando/bloqueados         */}
        {/* ============================================================== */}
        {!isLoading && activeDeliveries.length > 0 && isRouteStarted && (
          <div className="space-y-3">
            <div className="flex items-center justify-between px-1">
              <span className="text-xs font-bold font-heading uppercase tracking-wide text-slate-300 flex items-center gap-1.5">
                <Clock className="h-3.5 w-3.5 text-[#FF6B35]" />
                Clientes para Entrega ({activeDeliveries.length})
              </span>
              <span className="text-[11px] text-emerald-400 font-bold">
                1 ativo • {subsequentDeliveries.length} aguardando
              </span>
            </div>

            {/* 1. CLIENTE ATUAL (PRIMEIRO NÃO FINALIZADO) — BOTÕES ATIVOS */}
            {currentActiveDelivery && (
              <div className="rounded-2xl border-2 border-emerald-500 bg-[#0E1738] p-4 shadow-xl shadow-emerald-950/30 space-y-3">
                {/* Cabeçalho do Cliente 1 */}
                <div className="flex items-start justify-between gap-2 border-b border-[#1E2B58] pb-3">
                  <div className="flex items-start gap-2.5 min-w-0">
                    <span className="flex h-7 w-7 items-center justify-center rounded-full bg-emerald-500 text-slate-950 font-black text-xs shrink-0 font-heading">
                      1
                    </span>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <Badge className="bg-emerald-500 text-slate-950 text-[10px] font-black uppercase px-2 py-0.5">
                          Entrega Atual
                        </Badge>
                        <span className="font-mono text-xs font-bold text-[#60A5FA]">
                          {currentActiveDelivery.tracking_code}
                        </span>
                      </div>
                      <h2 className="font-heading text-base font-bold text-white mt-1 truncate">
                        {currentActiveDelivery.expand?.customer_id?.name || 'Cliente'}
                      </h2>
                    </div>
                  </div>

                  <div className="text-right shrink-0">
                    <span className="text-[10px] text-slate-400 block">Total</span>
                    <span className="font-heading text-sm font-black text-emerald-400">
                      R$ {Number(currentActiveDelivery.total_price || 0).toFixed(2)}
                    </span>
                  </div>
                </div>

                {/* Endereço e Detalhes */}
                <div className="space-y-2 text-xs text-slate-300">
                  <div className="flex items-start gap-2">
                    <MapPin className="h-4 w-4 text-[#FF6B35] shrink-0 mt-0.5" />
                    <div className="flex-1 min-w-0">
                      <p className="font-medium text-white leading-relaxed">
                        {currentActiveDelivery.expand?.customer_id?.street
                          ? `${currentActiveDelivery.expand.customer_id.street}${currentActiveDelivery.expand.customer_id.complement ? `, ${currentActiveDelivery.expand.customer_id.complement}` : ''} - ${currentActiveDelivery.expand.customer_id.neighborhood || ''}, ${currentActiveDelivery.expand.customer_id.city || ''}`
                          : currentActiveDelivery.expand?.customer_id?.address ||
                            'Endereço a confirmar'}
                      </p>
                      <div className="flex flex-wrap items-center gap-1.5 mt-1">
                        {currentActiveDelivery.expand?.customer_id?.postal_code ? (
                          <span className="text-[10px] font-mono text-slate-400">
                            CEP: {currentActiveDelivery.expand.customer_id.postal_code}
                          </span>
                        ) : (
                          <span className="text-[10px] font-mono text-amber-400/90 bg-amber-500/10 px-1.5 py-0.2 rounded border border-amber-500/30">
                            Sem CEP
                          </span>
                        )}
                        {currentActiveDelivery.expand?.customer_id?.plus_code && (
                          <span className="text-[10px] font-mono text-blue-300 bg-blue-500/20 px-1.5 py-0.2 rounded border border-blue-400/30">
                            Plus Code: {currentActiveDelivery.expand.customer_id.plus_code}
                          </span>
                        )}
                      </div>

                      {/* ITEM 1: Ponto de Referência em DESTAQUE AMARELO (Alerta Prioritário) */}
                      {currentActiveDelivery.expand?.customer_id?.reference_point && (
                        <div className="mt-2 p-2.5 rounded-xl bg-amber-500/20 border-2 border-amber-500/60 text-amber-100 shadow-md">
                          <div className="flex items-center gap-1.5 font-bold text-amber-300 text-xs">
                            <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 animate-pulse" />
                            <span>Ponto de Referência (Atenção ao Chegar):</span>
                          </div>
                          <p className="mt-1 text-xs font-semibold text-white leading-snug">
                            {currentActiveDelivery.expand.customer_id.reference_point}
                          </p>
                        </div>
                      )}
                    </div>
                  </div>

                  {currentActiveDelivery.expand?.customer_id?.phone && (
                    <div className="flex items-center gap-2 pt-0.5">
                      <a
                        href={`tel:${currentActiveDelivery.expand.customer_id.phone}`}
                        className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#0A1128] border border-[#1E2B58] text-slate-200 hover:bg-[#111F45]"
                      >
                        <Phone className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                        <span className="font-mono text-xs">
                          {currentActiveDelivery.expand.customer_id.phone}
                        </span>
                      </a>

                      {/* Abre direto na conversa do WhatsApp do cliente.
                          Helper centralizado openCustomerWhatsApp: no APK chama a
                          ponte nativa window.RotalyNativeGps.openWhatsApp (intent
                          direto no com.whatsapp, fora do WebView); no navegador
                          comum usa location.href com https://wa.me/55... */}
                      <button
                        type="button"
                        onClick={() => {
                          // Helper centralizado: normaliza DDI/9º dígito/máscara e
                          // prefere a ponte nativa (APK); navegador cai para wa.me.
                          const aberto = openCustomerWhatsApp(
                            currentActiveDelivery.expand?.customer_id?.phone,
                            buildCourierCustomerMessage(
                              currentActiveDelivery.expand?.customer_id?.name,
                              currentActiveDelivery.tracking_code,
                            ),
                          )
                          if (!aberto) {
                            toast.error('Cliente sem telefone válido para WhatsApp.')
                          }
                        }}
                        className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-emerald-600/20 border border-emerald-500/50 text-emerald-300 hover:bg-emerald-600/30 font-bold"
                      >
                        <MessageCircle className="h-3.5 w-3.5 shrink-0" />
                        <span className="text-xs">WhatsApp</span>
                      </button>
                    </div>
                  )}

                  {currentActiveDelivery.notes && (
                    <div className="p-2 rounded-lg bg-[#0A1128] border border-[#1E2B58] text-[11px] text-slate-300">
                      <span className="font-bold text-[#FF6B35]">Obs: </span>
                      {currentActiveDelivery.notes}
                    </div>
                  )}
                </div>

                {/* AVISO QUANDO REDIRECIONAMENTO JÁ ESTIVER INICIADO */}
                {currentActiveDelivery.redirection_status === 'initiated' && (
                  <div className="p-3 rounded-xl bg-amber-500/15 border border-amber-500/30 text-amber-200 text-xs space-y-1">
                    <div className="flex items-center gap-2 font-bold text-amber-300">
                      <Compass className="h-4 w-4 shrink-0 text-amber-400" />
                      <span>Redirecionamento em Andamento</span>
                    </div>
                    <p className="text-[11px] text-amber-100/90 leading-relaxed">
                      Ponto A registrado. Novo destino:{' '}
                      <strong>
                        {currentActiveDelivery.redirection_new_address || 'Endereço informado'}
                      </strong>
                      . Ao chegar lá, toque em <em>Concluir Entrega Redirecionada</em> para capturar
                      o Ponto B e o comprovante.
                    </p>
                    {currentActiveDelivery.redirection_new_address && (
                      <div className="pt-1">
                        <Button
                          type="button"
                          size="sm"
                          onClick={() => {
                            // Redirecionamento é navegação com destino único para o novo endereço
                            const destName = `Novo endereço (${currentActiveDelivery.expand?.customer_id?.name || 'Cliente'})`
                            const destAddr = currentActiveDelivery.redirection_new_address!
                            setNavigationTarget({
                              name: destName,
                              address: destAddr,
                              lat: undefined,
                              lng: undefined,
                              currentStopName: destName,
                              currentStopAddress: destAddr,
                              waypoints: [],
                              totalRemainingStops: 1,
                              currentWindowStopCount: 1,
                            })
                            setIsNavigationChoiceOpen(true)
                          }}
                          className="h-8 bg-amber-500 hover:bg-amber-600 text-slate-950 font-bold text-[11px] rounded-lg flex items-center gap-1.5"
                        >
                          <Navigation className="h-3.5 w-3.5" />
                          <span>Abrir navegação para o novo endereço</span>
                        </Button>
                      </div>
                    )}
                  </div>
                )}

                {/* BOTÕES DE AÇÃO: NAVEGAR / REDIRECIONAR / CONCLUIR */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                  {/* Iniciar Entrega / Navegar */}
                  <Button
                    type="button"
                    onClick={() => handleStartDelivery(currentActiveDelivery)}
                    className="h-12 bg-gradient-to-r from-[#0052CC] to-[#0066FF] hover:from-[#0047B3] hover:to-[#0052CC] text-white font-bold text-xs rounded-xl shadow-lg flex items-center justify-center gap-2 border border-blue-400/30"
                  >
                    <Navigation className="h-4 w-4 text-[#60A5FA]" />
                    <span>Iniciar Entrega (GPS)</span>
                  </Button>

                  {/* Finalizar / Comprovante */}
                  <Button
                    type="button"
                    onClick={() => {
                      setSelectedOrderForConfirmation(currentActiveDelivery)
                      setIsConfirmModalOpen(true)
                    }}
                    className={`h-12 text-slate-950 font-black text-xs rounded-xl shadow-lg flex items-center justify-center gap-2 border ${
                      currentActiveDelivery.redirection_status === 'initiated'
                        ? 'bg-gradient-to-r from-amber-400 to-amber-500 hover:from-amber-500 hover:to-amber-600 border-amber-300'
                        : 'bg-gradient-to-r from-emerald-500 to-emerald-600 hover:from-emerald-600 hover:to-emerald-700 border-emerald-400/40'
                    }`}
                  >
                    <CheckCircle className="h-4 w-4" />
                    <span>
                      {currentActiveDelivery.redirection_status === 'initiated'
                        ? 'Confirmar Entrega Redirecionada'
                        : 'Concluir Entrega'}
                    </span>
                  </Button>
                </div>

                {/* FLUXO ENTREGA REDIRECIONADA: CLIENTE EM OUTRO ENDEREÇO */}
                <div className="pt-0.5">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setSelectedOrderForRedirect(currentActiveDelivery)

                      // Requisito 3: Dica contextual na primeira vez que tocar no botão
                      if (typeof window !== 'undefined') {
                        try {
                          const hintSeen = localStorage.getItem(COURIER_POINT_A_HINT_KEY)
                          if (!hintSeen) {
                            safeSetLocalStorage(COURIER_POINT_A_HINT_KEY, 'true')
                            toast.info('📍 Gravando Ponto A no local atual', {
                              description:
                                'Sua posição GPS está sendo registrada para comprovar sua chegada física antes de ir ao novo endereço.',
                              duration: 6500,
                            })
                          }
                        } catch (err) {
                          console.warn('Erro ao acessar localStorage:', err)
                        }
                      }

                      setIsRedirectModalOpen(true)
                    }}
                    className="w-full h-11 border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/20 text-amber-200 hover:text-white font-bold text-xs rounded-xl flex items-center justify-center gap-2 transition shadow-sm"
                  >
                    <Compass className="h-4 w-4 text-amber-400 shrink-0" />
                    <span>
                      {currentActiveDelivery.redirection_status === 'initiated'
                        ? 'Alterar Novo Endereço / Ponto A'
                        : 'Cliente em outro endereço (Gravar Ponto A)'}
                    </span>
                  </Button>
                </div>

                {/* Marcar Pedido como Não Atendido (com motivo: ausente, recusa, endereço errado) */}
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setSelectedOrderForCancel(currentActiveDelivery)
                    setIsCancelModalOpen(true)
                  }}
                  className="w-full h-11 border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 font-bold text-xs rounded-xl flex items-center justify-center gap-2 transition"
                >
                  <XCircle className="h-4 w-4 text-rose-400" />
                  <span>Não Atendido (Ausente / Recusa / Endereço)</span>
                </Button>

                {/* Banner informativo de bloqueio do botão Voltar para base enquanto houver entregas pendentes */}
                <div className="p-3 rounded-xl bg-slate-900/60 border border-slate-700/60 flex items-center justify-between gap-2 text-xs text-slate-400">
                  <div className="flex items-center gap-2">
                    <Lock className="h-4 w-4 text-amber-400 shrink-0" />
                    <span>
                      Voltar para base: <strong>bloqueado</strong>
                    </span>
                  </div>
                  <span className="text-[11px] text-amber-400 font-medium">
                    Finalize todas as entregas
                  </span>
                </div>
              </div>
            )}

            {/* 2. DEMAIS CLIENTES NA SEQUÊNCIA (BLOQUEADOS / AGUARDANDO) */}
            {subsequentDeliveries.length > 0 && (
              <div className="space-y-2 pt-2">
                <div className="flex items-center gap-2 px-1">
                  <Lock className="h-3.5 w-3.5 text-slate-400" />
                  <span className="text-xs font-bold font-heading uppercase text-slate-400">
                    Próximos Clientes (Aguardando — finalize o atual)
                  </span>
                </div>

                <div className="space-y-2">
                  {subsequentDeliveries.map((order, idx) => {
                    const customer = order.expand?.customer_id
                    const stopNum = idx + 2
                    return (
                      <div
                        key={order.id}
                        className="p-3.5 rounded-xl border border-[#1E2B58] bg-[#0E1738]/50 opacity-60 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 cursor-not-allowed select-none"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <span className="flex h-6 w-6 items-center justify-center rounded-full bg-[#121E46] border border-[#1E2B58] text-slate-400 font-bold text-xs shrink-0 font-heading">
                            {stopNum}
                          </span>
                          <div className="min-w-0">
                            <p className="text-xs font-bold text-slate-300 truncate">
                              {customer?.name || 'Cliente'}
                            </p>
                            <p className="text-[11px] text-slate-400 truncate mt-0.5">
                              {customer?.street
                                ? `${customer.street}${customer.complement ? `, ${customer.complement}` : ''} - ${customer.neighborhood || customer.city || ''}`
                                : customer?.address || 'Endereço a confirmar'}
                            </p>
                            {customer?.reference_point && (
                              <div className="mt-1 inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-500/20 border border-amber-500/40 text-amber-300 text-[10px] font-bold">
                                <AlertTriangle className="h-3 w-3 shrink-0 text-amber-400" />
                                <span className="truncate max-w-[220px]">
                                  Ref: {customer.reference_point}
                                </span>
                              </div>
                            )}
                            {customer?.plus_code && (
                              <span className="ml-1.5 text-[9px] font-mono text-blue-300 bg-blue-500/20 px-1 py-0.2 rounded border border-blue-400/30">
                                {customer.plus_code}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center justify-between sm:justify-end gap-2 border-t sm:border-t-0 pt-2 sm:pt-0 border-[#1E2B58]/50">
                          <span className="font-mono text-xs text-slate-400">
                            {order.tracking_code}
                          </span>
                          <div className="flex items-center gap-1.5">
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => {
                                playOffRouteWarningSound()
                                toast.warning(
                                  `Entrega fora de ordem! Conclua primeiro a parada #${currentActiveDelivery ? currentActiveDelivery.sequence || 1 : 1} (${currentActiveDelivery?.expand?.customer_id?.name || 'Cliente atual'}).`,
                                  {
                                    description: `Parada #${stopNum} (${customer?.name || 'Cliente'}) só pode ser atendida após a conclusão da entrega atual.`,
                                    duration: 5000,
                                  },
                                )
                              }}
                              className="h-7 px-2 border-amber-500/30 bg-amber-500/10 hover:bg-amber-500/20 text-amber-400 text-[10px] font-bold rounded-lg flex items-center gap-1 cursor-pointer transition shadow-none"
                              title={`Parada #${stopNum} bloqueada. Toque para ouvir o alerta de fora de ordem.`}
                            >
                              <Lock className="h-3 w-3 text-amber-400" />
                              <span>Aguarde, parada #{stopNum}</span>
                            </Button>
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}
          </div>
        )}
      </main>

      {/* Links de suporte e download do APK Nativo no rodapé */}
      <div className="max-w-xl mx-auto w-full px-4 pt-1 pb-2 flex flex-col items-center justify-center gap-1.5 text-center">
        <div className="flex items-center justify-center gap-3 flex-wrap">
          {nativeGpsBridge.isNativeEnvironment() ? (
            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
              <CheckCircle2 className="h-3 w-3 text-emerald-400" />
              <span>Você já está usando o app nativo</span>
            </span>
          ) : (
            <a
              href="/app-download"
              className="text-[11px] text-cyan-400 hover:text-cyan-300 flex items-center gap-1 font-semibold underline decoration-dotted"
            >
              <Smartphone className="h-3.5 w-3.5" />
              <span>Baixar APK Nativo (GPS em 2º plano)</span>
            </a>
          )}

          <span className="text-slate-600">•</span>

          <button
            type="button"
            onClick={() => setIsIPhoneGuideOpen(true)}
            className="text-[11px] text-slate-400 hover:text-[#60A5FA] flex items-center gap-1.5 transition underline decoration-dotted"
          >
            <HelpCircle className="h-3.5 w-3.5" />
            <span>GPS no iPhone? Como liberar</span>
          </button>
        </div>
        <span className="font-mono text-[10px] text-slate-500">{APP_VERSION_LABEL}</span>
      </div>

      {/* BOTÃO FLUTUANTE DE CHAT RÁPIDO DO ENTREGADOR (ACESSÍVEL SEMPRE DURANTE A ROTA) */}
      <div className="fixed bottom-20 right-4 z-40 sm:bottom-6 sm:right-6">
        <Button
          type="button"
          onClick={() => {
            setIsChatModalOpen(true)
            setUnreadChatCount(0)
          }}
          className="relative h-14 w-14 rounded-full bg-gradient-to-tr from-[#002855] via-[#0052CC] to-[#00A3FF] hover:from-[#001D3D] hover:to-[#0052CC] text-white shadow-2xl border-2 border-white/20 flex items-center justify-center p-0 transition-transform active:scale-95"
          title="Chat Rápido com a Base / Vendedor"
        >
          <MessageCircle className="h-7 w-7 text-white drop-shadow-md" />
          {unreadChatCount > 0 && (
            <span className="absolute -top-1 -right-1 flex h-5 min-w-[20px] items-center justify-center rounded-full bg-rose-500 text-[11px] font-black text-white px-1.5 ring-2 ring-white animate-bounce shadow-md">
              {unreadChatCount > 9 ? '9+' : unreadChatCount}
            </span>
          )}
        </Button>
      </div>

      {/* Modal de Chat Rápido do Entregador com as 4 Respostas Rápidas */}
      {user && (
        <CourierChatModal
          open={isChatModalOpen}
          onOpenChange={(v) => {
            setIsChatModalOpen(v)
            if (!v && user?.id) {
              chatService
                .getUnreadCount(user.id)
                .then((cnt) => setUnreadChatCount(cnt))
                .catch(() => {})
            }
          }}
          currentUser={user as any}
          currentActiveDelivery={currentActiveDelivery}
          currentRouteBatchKey={
            currentActiveDelivery?.route_batch_key ||
            currentRouteOrders[0]?.route_batch_key ||
            orders[0]?.route_batch_key
          }
        />
      )}

      {/* Navegação Inferior Mobile Mantida Intacta */}
      <CourierBottomNav />

      {/* Guia Modal Interativo de Liberação de GPS no iPhone */}
      <IPhoneGpsGuideModal
        open={isIPhoneGuideOpen}
        onOpenChange={setIsIPhoneGuideOpen}
        onRetry={() => {
          if (triggerImmediateGpsRef.current) {
            triggerImmediateGpsRef.current()
          }
        }}
      />

      {/* Modal de Instruções de Otimização de Bateria e GPS Contínuo (PATCH 5) */}
      <CourierBatteryGuideModal
        open={isBatteryGuideOpen}
        onClose={() => setIsBatteryGuideOpen(false)}
        onAcknowledge={() => {
          setIsBatteryGuideOpen(false)
        }}
      />

      {/* Modal de Instruções de Permissão de Segundo Plano (Item K3) */}
      <CourierBackgroundPermissionModal
        open={isBackgroundPermissionModalOpen}
        onClose={() => setIsBackgroundPermissionModalOpen(false)}
        onAcknowledge={async () => {
          setIsBackgroundPermissionModalOpen(false)
          // Registrar em audit_trail a ciência do entregador
          if (user?.id) {
            try {
              await pb.collection('audit_trail').create({
                user_id: user.id,
                collection: 'users',
                record_id: user.id,
                courier_id: user.id,
                action: 'ciencia_permissao_background_location',
                field: 'status',
                old_value: 'permissao_insuficiente',
                new_value: 'orientado_permitir_o_tempo_todo',
                timestamp: new Date().toISOString(),
                metadata: {
                  system_trigger: false,
                  actor_name: user.name || user.email || 'Entregador',
                  tutorial_acknowledged_at: new Date().toISOString(),
                  key: BACKGROUND_PERMISSION_ACK_KEY,
                },
              })
            } catch (auditErr) {
              console.warn('Erro ao registrar ciência no audit_trail:', auditErr)
            }
          }
          await checkBackgroundPermissionHealth()
        }}
      />

      {/* Modal de Conclusão com Foto e Assinatura (Fluxo de Comprovante) */}
      <DeliveryConfirmationModal
        order={selectedOrderForConfirmation}
        open={isConfirmModalOpen}
        onOpenChange={setIsConfirmModalOpen}
        onConfirmed={loadCourierOrders}
        courierId={user?.id}
        locations={locations}
        allOrders={orders}
      />

      {/* Modal de Entrega Redirecionada (Grava Ponto A e pede novo endereço) */}
      <RedirectDeliveryModal
        order={selectedOrderForRedirect}
        courierId={user?.id}
        open={isRedirectModalOpen}
        onOpenChange={setIsRedirectModalOpen}
        onRedirectionStarted={(updatedOrder) => {
          setOrders((prev) => prev.map((o) => (o.id === updatedOrder.id ? updatedOrder : o)))
          loadCourierOrders()
        }}
      />

      {/* Modal de Cancelamento de Entrega com os 4 Motivos Exatos */}
      <CancelDeliveryModal
        order={selectedOrderForCancel}
        open={isCancelModalOpen}
        onOpenChange={setIsCancelModalOpen}
        onCancelled={loadCourierOrders}
      />

      {/* Tutorial Ilustrado de Onboarding (Primeira Abertura e Redireção) */}
      <CourierRedirectionTutorialModal
        open={isTutorialModalOpen}
        onOpenChange={setIsTutorialModalOpen}
      />

      {/* ITEM 3: Odômetro removido por completo (sem modal de foto/leitura de odômetro) */}

      {/* Alerta de Presença Forçada em Tela Cheia Vermelha (Bloco 1) */}
      <ForcedPresenceAlert
        open={forcedAlertOpen}
        reason={forcedAlertReason}
        details={forcedAlertDetails}
        onAcknowledge={handleAcknowledgeForcedAlert}
        actionLabel={
          forcedAlertReason === 'at_base_unfinalized' ? 'Finalizar Rota Agora' : undefined
        }
        onAction={
          forcedAlertReason === 'at_base_unfinalized'
            ? () => {
                handleAcknowledgeForcedAlert()
                handleFinishFullRoute(false)
              }
            : undefined
        }
      />

      {/* Modal de Navegação Externa (Google Maps com rota otimizada) */}
      <NavigationAppChoiceModal
        open={isNavigationChoiceOpen}
        onOpenChange={setIsNavigationChoiceOpen}
        destinationName={navigationTarget?.name}
        destinationAddress={navigationTarget?.address}
        firstStopName={navigationTarget?.currentStopName}
        firstStopAddress={navigationTarget?.currentStopAddress}
        lat={navigationTarget?.lat}
        lng={navigationTarget?.lng}
        origin={
          currentCourierLocation
            ? { lat: currentCourierLocation.lat, lng: currentCourierLocation.lng }
            : undefined
        }
        remainingWaypoints={navigationTarget?.waypoints}
        totalRemainingStops={navigationTarget?.totalRemainingStops}
        currentWindowStopCount={navigationTarget?.currentWindowStopCount}
        onNavigateStarted={() => {
          // Quando o entregador inicia a navegação externa para uma entrega,
          // registramos o evento para telemetria/auditoria
          if (currentActiveDelivery?.id) {
            deliveryService
              .logAuditTrail({
                action: 'navigation_started',
                collection: 'orders',
                record_id: currentActiveDelivery.id,
                user_id: user?.id,
                courier_id: user?.id,
                empresa_id: currentActiveDelivery.empresa_id,
                metadata: {
                  notes: `Navegação GPS Google Maps iniciada. Primeira parada: ${navigationTarget?.currentStopName || 'cliente'}. Destino final do trecho: ${navigationTarget?.name || 'cliente'}${
                    navigationTarget?.waypoints && navigationTarget.waypoints.length > 0
                      ? ` com ${navigationTarget.waypoints.length} waypoints intermediários na sequência exata da rota otimizada`
                      : ''
                  }`,
                },
              })
              .catch(() => {})
          }
        }}
      />
    </div>
  )
}
