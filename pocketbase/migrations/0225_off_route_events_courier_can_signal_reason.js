/// <reference path="../pb_data/types.d.ts" />
/**
 * 0225: permite que o proprio entregador feche o circuito da Inteligencia de
 * Rotas sinalizando o motivo no episodio ABERTO dele em off_route_events.
 * O courier pode atualizar apenas deviation_reason / macro_reason: qualquer
 * outro campo alterado no body invalida a regra (integridade da alimentacao
 * coordenada / distancia / duracao / tipo fica preservada).
 */
migrate(
  (app) => {
    const col = app.findCollectionByNameOrId('off_route_events')
    col.updateRule =
      "@request.auth.id != '' && (@request.auth.role = 'master' || @request.auth.role = 'admin' || (courier_id = @request.auth.id && @request.body.courier_id:changed = false && @request.body.order_id:changed = false && @request.body.event_type:changed = false && @request.body.distance_deviation_meters:changed = false && @request.body.stop_duration_seconds:changed = false && @request.body.lat:changed = false && @request.body.lng:changed = false && @request.body.address:changed = false && @request.body.notes:changed = false))"
    app.save(col)
  },
  (app) => {
    const col = app.findCollectionByNameOrId('off_route_events')
    col.updateRule =
      "@request.auth.id != '' && (@request.auth.role = 'master' || @request.auth.role = 'admin')"
    app.save(col)
  },
)
