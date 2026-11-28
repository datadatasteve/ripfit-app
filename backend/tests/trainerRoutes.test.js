// Phase 1C-1: proves the access helper is the only way a trainer reaches
// client data. Every route under /trainer/clients/:clientId/... must run
// requireTrainerAccess(category) before its handler, and no other trainer
// route may take a :clientId except the category switch (which checks the
// relationship itself and returns no client data).
const routes = require('../src/routes/trainerRoutes');
const { CATEGORIES } = require('../src/utils/trainerAccess');

const layersOf = router => router.stack.filter(l => l.route);

describe('trainer routes', () => {
  test('every client-data route goes through requireTrainerAccess first', () => {
    const layers = layersOf(routes.clientData);
    expect(layers.length).toBeGreaterThanOrEqual(8);
    for (const l of layers) {
      const handlers = l.route.stack.map(s => s.handle);
      const gate = handlers.findIndex(h => h.isTrainerAccess === true);
      expect({ path: l.route.path, gate }).toEqual({ path: l.route.path, gate: 0 });
      expect(CATEGORIES).toContain(handlers[0].category);
      expect(handlers.length).toBe(2);
    }
  });

  test('client data is mounted only under /clients/:clientId', () => {
    const mounts = routes.trainer.stack.filter(l => !l.route && l.handle === routes.clientData);
    expect(mounts.length).toBe(1);
    const direct = layersOf(routes.trainer).map(l => l.route.path).filter(p => p.includes(':clientId'));
    expect(direct).toEqual(['/clients/:clientId/categories']);
  });

  test('no other router exposes trainer access to client data', () => {
    for (const name of ['invites', 'myTrainers', 'notifications', 'demo', 'mealPlans', 'messages']) {
      for (const l of layersOf(routes[name])) expect(l.route.path).not.toMatch(/clientId/);
    }
  });
});
