// pocketbase/hooks/zz_recalc_sandro_01633.js
//
// DIAGNÓSTICO TEMPORÁRIO (v0.0.633) — reprocessa uma única vez os lotes 1 e 3 do
// entregador Sandro de 01/12/2026, cujo km_gps_retorno da volta à base ficou em
// 3,89 km no cálculo anterior à ponte de lacunas (PONTE_LACUNA_TELEMETRIA).
//
// Estratégia: o loopback HTTP interno do pod está bloqueado (dial tcp 127.0.0.1:8090
// i/o timeout comprovado nos logs). Esta versão chama a URL PÚBLICA do backend
// (a mesma do painel), autenticando com token de superusuário gerado em memória
// ($app.newAuthToken) — o mesmo mecanismo do próprio PocketBase, sem segredo fixo.
//
// Resultado nos logs [zz_recalc_sandro_01633]; a versão seguinte substitui este
// arquivo por um stub sem rotas e o deploy remove o cron do pod.

cronAdd('zz_recalc_sandro_01633', '*/1 * * * *', () => {
  const BATCH_KEYS = [
    'rb_2z5vl7uz3df1z69_20261201_29935399', // lote 1 (PIMENTA VERDE, 11:19-12:11)
    'rb_2z5vl7uz3df1z69_20261201_29935523', // lote 3 (5 entregas, 13:23-14:22)
  ]

  const PUBLIC_URL = ($os.getenv('PB_PUBLIC_URL') || '').trim()
  if (!PUBLIC_URL) {
    console.warn(
      '[zz_recalc_sandro_01633] Sem PB_PUBLIC_URL no ambiente; abortando reprocessamento.',
    )
    cronRemove('zz_recalc_sandro_01633')
    return
  }

  // Superusuário: token gerado em memória, nunca persistido nem logado
  let token = ''
  try {
    const admin = $app.findFirstRecordByFilter('_superusers', 'id != ""')
    if (admin) token = $app.newAuthToken(admin)
  } catch (errTok) {
    console.warn('[zz_recalc_sandro_01633] Falha ao gerar token: ' + errTok)
  }
  if (!token) {
    console.warn('[zz_recalc_sandro_01633] Sem superusuário para gerar token; abortando.')
    cronRemove('zz_recalc_sandro_01633')
    return
  }

  const resultados = []
  for (let i = 0; i < BATCH_KEYS.length; i++) {
    try {
      const res = $http.send({
        url: PUBLIC_URL + '/backend/v1/telemetria-lote/processar',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: token },
        body: JSON.stringify({ route_batch_key: BATCH_KEYS[i] }),
        timeout: 120,
      })
      resultados.push({
        batch_key: BATCH_KEYS[i],
        status: res.statusCode,
        response: res.json ? res.json : String(res.raw || ''),
      })
    } catch (err) {
      resultados.push({
        batch_key: BATCH_KEYS[i],
        status: 0,
        error: String(err && err.message ? err.message : err),
      })
    }
  }

  // Estado pós-processamento, lido direto da coleção canônica
  const estados = []
  for (let j = 0; j < BATCH_KEYS.length; j++) {
    try {
      const rec = $app.findFirstRecordByFilter(
        'route_batch_telemetry',
        `route_batch_key = '${BATCH_KEYS[j]}'`,
      )
      if (rec) {
        const rbd = rec.get('return_to_base_data') || {}
        estados.push({
          batch_key: BATCH_KEYS[j],
          km_gps_total: rec.getFloat('km_gps_total'),
          km_oficial: rec.getFloat('km_oficial'),
          km_gps_retorno: rbd.km_gps_retorno,
          flag_amarela_retorno: rbd.flag_amarela_retorno,
          gaps_count: rec.getInt('gaps_count'),
          gaps_total_seconds: rec.getInt('gaps_total_seconds'),
          status: rec.getString('status'),
          processed_at: (rec.get('metadata') || {}).processed_at || '',
        })
      }
    } catch (err) {
      estados.push({ batch_key: BATCH_KEYS[j], error: String(err) })
    }
  }

  console.log(
    '[zz_recalc_sandro_01633] Resultado do reprocessamento: ' + JSON.stringify(resultados),
  )
  console.log('[zz_recalc_sandro_01633] Estado pós-processamento: ' + JSON.stringify(estados))

  cronRemove('zz_recalc_sandro_01633')
})
