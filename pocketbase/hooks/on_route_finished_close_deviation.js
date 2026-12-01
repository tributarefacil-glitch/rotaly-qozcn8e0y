// pocketbase/hooks/on_route_finished_close_deviation.js
//
// QUANDO UMA ROTA É FINALIZADA (route_finished = true), CONSOLIDA E FECHA
// QUALQUER EPISÓDIO ABERTO DE DESVIO OU PARADA NÃO PLANEJADA PARA O LOTE
//
// [INTELIGENCIA DE ROTAS - COLETA] O fechamento agora é enriquecido:
// duração total, coordenadas de início/fim e macro_reason='nao_sinalizado'
// quando o entregador não sinalizou o motivo. NÃO altera cálculo de rota,
// km ou liberação de lote — apenas qualidade de dados de coleta.

onRecordAfterUpdateSuccess((e) => {
  try {
    const targetOrder = e.record
    const originalOrder = targetOrder.original()
    const incomingRouteFinished = targetOrder.getBool('route_finished')
    const wasRouteFinished = originalOrder ? originalOrder.getBool('route_finished') : false

    // Disparar somente na transição de falso para verdadeiro
    if (!incomingRouteFinished || wasRouteFinished) {
      return
    }

    const courierId = targetOrder.getString('courier_id')
    const batchKey = targetOrder.getString('route_batch_key')

    if (!courierId) {
      return
    }

    let filterStr = `courier_id = '${courierId}'`
    if (batchKey) {
      filterStr += ` && notes ~ '${batchKey}'`
    }

    const appInstance = e.app || $app
    const openDevEvs = appInstance.findRecordsByFilter(
      'off_route_events',
      filterStr,
      '-created',
      20,
      0,
    )

    const nowIso = new Date().toISOString()
    const closeTimeMs = Date.now()
    for (let i = 0; i < openDevEvs.length; i++) {
      const ev = openDevEvs[i]
      const notes = ev.getString('notes') || ''
      if (!notes.includes('[fechado')) {
        try {
          const epStart = new Date(ev.getString('created')).getTime()
          const totalDur = Math.max(1, Math.round((closeTimeMs - epStart) / 1000))
          ev.set('stop_duration_seconds', totalDur)
          // Coordenada final = posição do entregador no fechamento do lote (se existir)
          try {
            const lastLocs = appInstance.findRecordsByFilter(
              'locations',
              `user_id = '${courierId}'`,
              '-created',
              1,
              0,
            )
            if (lastLocs.length > 0) {
              const endLat = lastLocs[0].getFloat('lat')
              const endLng = lastLocs[0].getFloat('lng')
              if (endLat && endLng) {
                ev.set('lat', endLat)
                ev.set('lng', endLng)
                const startLat = ev.getFloat('start_lat')
                const startLng = ev.getFloat('start_lng')
                if (!startLat || !startLng) {
                  ev.set('start_lat', endLat)
                  ev.set('start_lng', endLng)
                }
              }
            }
          } catch (errLoc) {
            console.log(
              '[on_route_finished_close_deviation] Aviso ao buscar última posição:',
              errLoc,
            )
          }
          // Macro-reason padrão quando o entregador não sinalizou: base nunca fica ambígua
          if ((ev.getString('deviation_reason') || '') === '') {
            ev.set('macro_reason', 'nao_sinalizado')
          }
          ev.set('notes', `${notes} [fechado - lote concluído em ${nowIso.slice(11, 19)} UTC]`)
          appInstance.save(ev)
        } catch (errSave) {
          console.log('[on_route_finished_close_deviation] Erro ao fechar evento:', errSave)
        }
      }
    }
  } catch (err) {
    console.log('[on_route_finished_close_deviation] Erro no hook:', err)
  } finally {
    e.next()
  }
}, 'orders')
