import type { AlertType } from '@bourse/core';
import type { Delivery, Message } from '@bourse/providers';
import { describe, expect, it, vi } from 'vitest';
import { DeliveryRetries, evaluateAlerts, RETRY_DELAYS_MS } from './alerts';
import { silentLogger } from './log';
import { MemoryStore } from './memory-store';
import type { FreshQuote } from './poll';

const inSession = new Date('2026-09-25T10:00:00Z');
const weekend = new Date('2026-09-26T10:00:00Z');

const inst = { id: 'i1', symbol: 'CW8.PA', name: 'Amundi World' };
const quote = (price: number, prevClose: number | null = 100): FreshQuote => ({
  instrument: inst,
  price,
  prevClose,
  quotedAt: inSession,
});

const setup = (type: AlertType, threshold: number) => {
  const store = new MemoryStore();
  store.alerts = [
    {
      id: 'a1',
      userId: 'u1',
      instrumentId: 'i1',
      type,
      threshold,
      channels: ['discord', 'email'],
      status: 'active',
    },
  ];
  store.settings = [
    {
      userId: 'u1',
      discordWebhookUrl: 'https://discord.com/api/webhooks/1/x',
      email: 'me@example.com',
      summaryEnabled: true,
      summaryTime: '17:45',
      lastSummaryOn: null,
    },
  ];
  return store;
};

const notifierReturning = (d: Delivery) => ({
  notify: vi.fn(async (_s: unknown, _c: readonly string[], _m: Message) => d),
});

describe('evaluateAlerts', () => {
  it("déclenche une alerte de prix, envoie et enregistre l'événement", async () => {
    const store = setup('price_above', 105);
    const notifier = notifierReturning({ discord: 'sent', email: 'sent' });
    const r = await evaluateAlerts([quote(106)], {
      store,
      notifier,
      log: silentLogger,
      now: inSession,
    });
    expect(r.triggered).toBe(1);
    expect(store.alerts[0]!.status).toBe('triggered');
    expect(store.events).toHaveLength(1);
    expect(store.events[0]).toMatchObject({ alertId: 'a1', value: 106 });
    const msg = notifier.notify.mock.calls[0]![2];
    expect(msg.title).toContain('Amundi World');
    expect(msg.title.replace(/\s+/g, ' ')).toContain('105,00');
  });

  it('gain sur la position : PRU calculé portefeuille par portefeuille', async () => {
    // PEA : 10 à 100 ; CTO : 10 achetés à 200 puis vendus → position 10 au PRU de 100
    const store = setup('position_pl_above', 50);
    const order = (
      id: string,
      portfolioId: string,
      side: 'buy' | 'sell',
      unitPrice: number,
      day: number,
    ) => ({
      id,
      userId: 'u1',
      instrumentId: 'i1',
      portfolioId,
      side,
      quantity: 10,
      unitPrice,
      fees: 0,
      executedAt: `2026-01-0${day}T09:00:00Z`,
    });
    store.orders = [
      order('o1', 'pea', 'buy', 100, 5),
      order('o2', 'cto', 'buy', 200, 6),
      order('o3', 'cto', 'sell', 200, 7),
    ];
    // cours 160 : +60 % sur un PRU de 100 (un PRU mélangé de 150 donnerait +6,7 %)
    const r = await evaluateAlerts([quote(160)], {
      store,
      notifier: notifierReturning({ discord: 'sent' }),
      log: silentLogger,
      now: inSession,
    });
    expect(r.triggered).toBe(1);
  });

  it("ne se déclenche qu'une seule fois", async () => {
    const store = setup('price_above', 105);
    const notifier = notifierReturning({ discord: 'sent' });
    const deps = { store, notifier, log: silentLogger, now: inSession };
    await evaluateAlerts([quote(106)], deps);
    await evaluateAlerts([quote(107)], deps);
    expect(notifier.notify).toHaveBeenCalledTimes(1);
    expect(store.events).toHaveLength(1);
  });

  it('ne fait rien tant que la condition est fausse', async () => {
    const store = setup('price_above', 105);
    const notifier = notifierReturning({ discord: 'sent' });
    await evaluateAlerts([quote(104.99)], { store, notifier, log: silentLogger, now: inSession });
    expect(notifier.notify).not.toHaveBeenCalled();
    expect(store.alerts[0]!.status).toBe('active');
  });

  it('variation du jour', async () => {
    const store = setup('day_change_up', 5);
    const notifier = notifierReturning({ discord: 'sent' });
    await evaluateAlerts([quote(105.5, 100)], {
      store,
      notifier,
      log: silentLogger,
      now: inSession,
    });
    expect(store.alerts[0]!.status).toBe('triggered');
  });

  it('gain sur position : utilise le PRU calculé depuis les ordres', async () => {
    const store = setup('position_pl_above', 10);
    store.orders = [
      {
        id: 'o1',
        userId: 'u1',
        instrumentId: 'i1',
        side: 'buy',
        quantity: 10,
        unitPrice: 100,
        fees: 0,
        executedAt: '2026-01-05T10:00:00Z',
      },
    ];
    const notifier = notifierReturning({ discord: 'sent' });
    const deps = { store, notifier, log: silentLogger, now: inSession };
    await evaluateAlerts([quote(109.9)], deps);
    expect(store.alerts[0]!.status).toBe('active');
    await evaluateAlerts([quote(110)], deps);
    expect(store.alerts[0]!.status).toBe('triggered');
  });

  it('gain sur position sans position ouverte : jamais déclenchée', async () => {
    const store = setup('position_pl_above', 1);
    const notifier = notifierReturning({ discord: 'sent' });
    await evaluateAlerts([quote(500)], { store, notifier, log: silentLogger, now: inSession });
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it('échec de tous les canaux : alerte remise en active, aucun événement', async () => {
    const store = setup('price_above', 105);
    const notifier = notifierReturning({
      discord: 'error: Discord HTTP 500',
      email: 'error: Resend HTTP 500',
    });
    const r = await evaluateAlerts([quote(106)], {
      store,
      notifier,
      log: silentLogger,
      now: inSession,
    });
    expect(r.triggered).toBe(0);
    expect(store.alerts[0]!.status).toBe('active');
    expect(store.events).toHaveLength(0);
  });

  it('panne passagère : nouvelles tentatives espacées puis échec consigné', async () => {
    const store = setup('price_above', 105);
    const delivery = {
      discord: 'error: Discord HTTP 503',
      email: 'error: Resend HTTP 500',
    } as const;
    const notifier = notifierReturning(delivery);
    const retries = new DeliveryRetries();
    const at = (ms: number) => new Date(inSession.getTime() + ms);
    const run = (t: Date) =>
      evaluateAlerts([quote(106)], { store, notifier, log: silentLogger, now: t, retries });

    await run(at(0));
    expect(notifier.notify).toHaveBeenCalledTimes(1);
    // cycle suivant (30 s) : le délai d'une minute n'est pas écoulé, pas d'envoi
    await run(at(30_000));
    expect(notifier.notify).toHaveBeenCalledTimes(1);
    expect(store.alerts[0]!.status).toBe('active');

    // chaque tentative attend son délai ; la dernière consigne l'échec
    let t = 0;
    for (const delay of RETRY_DELAYS_MS) {
      t += delay;
      await run(at(t));
    }
    expect(notifier.notify).toHaveBeenCalledTimes(RETRY_DELAYS_MS.length + 1);
    expect(store.alerts[0]!.status).toBe('triggered');
    expect(store.events).toHaveLength(1);
    expect(store.events[0]!.delivery).toEqual(delivery);

    // plus aucun envoi ensuite
    await run(at(t + 3_600_000));
    expect(notifier.notify).toHaveBeenCalledTimes(RETRY_DELAYS_MS.length + 1);
  });

  it('erreur définitive (webhook supprimé) : échec consigné aussitôt, alerte déclenchée', async () => {
    const store = setup('price_above', 105);
    store.alerts[0]!.channels = ['discord'];
    const notifier = notifierReturning({ discord: 'error: Discord HTTP 404' });
    const retries = new DeliveryRetries();
    await evaluateAlerts([quote(106)], {
      store,
      notifier,
      log: silentLogger,
      now: inSession,
      retries,
    });
    expect(store.alerts[0]!.status).toBe('triggered');
    expect(store.events).toHaveLength(1);
    expect(store.events[0]!.delivery).toEqual({ discord: 'error: Discord HTTP 404' });
    await evaluateAlerts([quote(106)], {
      store,
      notifier,
      log: silentLogger,
      now: new Date(inSession.getTime() + 60 * 60_000),
      retries,
    });
    expect(notifier.notify).toHaveBeenCalledTimes(1);
  });

  it('succès après un échec passager : envoi enregistré normalement', async () => {
    const store = setup('price_above', 105);
    const notifier = notifierReturning({ discord: 'error: Discord HTTP 500' });
    const retries = new DeliveryRetries();
    await evaluateAlerts([quote(106)], {
      store,
      notifier,
      log: silentLogger,
      now: inSession,
      retries,
    });
    notifier.notify.mockResolvedValue({ discord: 'sent' });
    const r = await evaluateAlerts([quote(106)], {
      store,
      notifier,
      log: silentLogger,
      now: new Date(inSession.getTime() + RETRY_DELAYS_MS[0]!),
      retries,
    });
    expect(r.triggered).toBe(1);
    expect(store.events[0]!.delivery).toEqual({ discord: 'sent' });
    expect(retries.attempts('a1')).toBe(0);
  });

  it('succès partiel : enregistrée avec le détail par canal', async () => {
    const store = setup('price_above', 105);
    const notifier = notifierReturning({ discord: 'sent', email: 'error: Resend HTTP 500' });
    await evaluateAlerts([quote(106)], { store, notifier, log: silentLogger, now: inSession });
    expect(store.alerts[0]!.status).toBe('triggered');
    expect(store.events[0]!.delivery).toEqual({ discord: 'sent', email: 'error: Resend HTTP 500' });
  });

  it("aucun canal configuré : consignée dans l'historique, pas de boucle de retry", async () => {
    const store = setup('price_above', 105);
    const notifier = notifierReturning({ discord: 'not_configured', email: 'not_configured' });
    await evaluateAlerts([quote(106)], { store, notifier, log: silentLogger, now: inSession });
    expect(store.alerts[0]!.status).toBe('triggered');
    expect(store.events).toHaveLength(1);
  });

  it('hors séance : les cotes de la veille ne déclenchent rien', async () => {
    const store = setup('price_above', 105);
    const notifier = notifierReturning({ discord: 'sent' });
    await evaluateAlerts([quote(200)], { store, notifier, log: silentLogger, now: weekend });
    expect(notifier.notify).not.toHaveBeenCalled();
    expect(store.alerts[0]!.status).toBe('active');
  });

  it('alerte sur un instrument sans cote ce cycle : ignorée', async () => {
    const store = setup('price_above', 105);
    store.alerts[0]!.instrumentId = 'other';
    const notifier = notifierReturning({ discord: 'sent' });
    await evaluateAlerts([quote(200)], { store, notifier, log: silentLogger, now: inSession });
    expect(notifier.notify).not.toHaveBeenCalled();
  });
});

describe('alertes enrichies', () => {
  const run = (store: MemoryStore, price: number, now = inSession) =>
    evaluateAlerts([quote(price)], {
      store,
      notifier: notifierReturning({ discord: 'sent' }),
      log: silentLogger,
      now,
    });

  it('baisse depuis le plus haut : le plus haut suit le cours, puis la baisse déclenche', async () => {
    const store = setup('drawdown_from_high', -10);
    await run(store, 100);
    expect(store.alerts[0]!.referenceValue).toBe(100);
    await run(store, 120);
    expect(store.alerts[0]!.referenceValue).toBe(120);
    expect((await run(store, 109)).triggered).toBe(0);
    expect((await run(store, 108)).triggered).toBe(1); // 108 / 120 − 1 = −10 %
  });

  it('portefeuille : valeur totale sous un seuil, note rappelée', async () => {
    const store = setup('portfolio_value_below', 1500);
    store.alerts[0]!.instrumentId = null;
    store.alerts[0]!.note = 'vérifier le stop';
    store.orders = [
      {
        id: 'o1',
        userId: 'u1',
        instrumentId: 'i1',
        side: 'buy',
        quantity: 10,
        unitPrice: 100,
        fees: 0,
        executedAt: '2026-01-05T09:00:00Z',
      },
    ];
    const notifier = notifierReturning({ discord: 'sent' });
    const r = await evaluateAlerts([quote(149)], {
      store,
      notifier,
      log: silentLogger,
      now: inSession,
    });
    expect(r.triggered).toBe(1);
    const message = notifier.notify.mock.calls[0]![2];
    expect(message.title).toContain('Portefeuille');
    expect(message.body).toContain('vérifier le stop');
  });

  it("réarmement : après le délai, seulement quand la condition n'est plus vraie", async () => {
    const store = setup('price_above', 105);
    store.alerts[0]!.rearmMinutes = 60;
    await run(store, 106);
    expect(store.alerts[0]!.status).toBe('triggered');

    const later = new Date(inSession.getTime() + 61 * 60_000);
    expect((await run(store, 107, later)).rearmed).toBe(0); // toujours au-dessus
    expect((await run(store, 104, later)).rearmed).toBe(1);
    expect(store.alerts[0]!.status).toBe('active');
  });

  it('sans délai : pas de réarmement automatique', async () => {
    const store = setup('price_above', 105);
    await run(store, 106);
    const muchLater = new Date(inSession.getTime() + 3 * 3600_000);
    expect((await run(store, 100, muchLater)).rearmed).toBe(0);
  });

  describe('cotes de la séance en cours seulement', () => {
    // vendredi 25 septembre 2026, 08:56 Paris : fenêtre de polling ouverte, séance pas encore
    const beforeOpen = new Date('2026-09-25T06:56:00Z');
    const lastClose = new Date('2026-09-24T15:30:00Z'); // jeudi 17:30 Paris
    const stale = (price: number, prevClose = 100): FreshQuote => ({
      instrument: inst,
      price,
      prevClose,
      quotedAt: lastClose,
    });

    it("avant l'ouverture, la clôture de la veille ne déclenche rien", async () => {
      const store = setup('price_below', 105);
      const notifier = notifierReturning({ discord: 'sent' });
      const r = await evaluateAlerts([stale(100)], {
        store,
        notifier,
        log: silentLogger,
        now: beforeOpen,
      });
      expect(r.triggered).toBe(0);
      expect(notifier.notify).not.toHaveBeenCalled();
      expect(store.alerts[0]!.status).toBe('active');
    });

    it('place fermée en pleine séance Euronext : cote de la veille ignorée', async () => {
      const store = setup('day_change_down', -5);
      const notifier = notifierReturning({ discord: 'sent' });
      const r = await evaluateAlerts([stale(90, 100)], {
        store,
        notifier,
        log: silentLogger,
        now: inSession,
      });
      expect(r.triggered).toBe(0);
    });

    it('baisse depuis le plus haut : le plus haut ne suit pas une cote de la veille', async () => {
      const store = setup('drawdown_from_high', -10);
      await evaluateAlerts([stale(130)], {
        store,
        notifier: notifierReturning({ discord: 'sent' }),
        log: silentLogger,
        now: beforeOpen,
      });
      expect(store.alerts[0]!.referenceValue ?? null).toBe(null);
    });

    it("portefeuille : sans aucune cote du jour, pas d'évaluation", async () => {
      const store = setup('portfolio_value_below', 1500);
      store.alerts[0]!.instrumentId = null;
      store.orders = [
        {
          id: 'o1',
          userId: 'u1',
          instrumentId: 'i1',
          side: 'buy',
          quantity: 10,
          unitPrice: 100,
          fees: 0,
          executedAt: '2026-01-05T09:00:00Z',
        },
      ];
      const r = await evaluateAlerts([stale(100)], {
        store,
        notifier: notifierReturning({ discord: 'sent' }),
        log: silentLogger,
        now: beforeOpen,
      });
      expect(r.triggered).toBe(0);
    });

    it('portefeuille : une ligne sans cote du jour ne compte pas dans la variation du jour', async () => {
      const store = setup('portfolio_day_change_down', -5);
      store.alerts[0]!.instrumentId = null;
      const other = { id: 'i2', symbol: 'SAP.DE', name: 'SAP' };
      store.orders = [
        {
          id: 'o1',
          userId: 'u1',
          instrumentId: 'i1',
          side: 'buy',
          quantity: 10,
          unitPrice: 100,
          fees: 0,
          executedAt: '2026-01-05T09:00:00Z',
        },
        {
          id: 'o2',
          userId: 'u1',
          instrumentId: 'i2',
          side: 'buy',
          quantity: 10,
          unitPrice: 100,
          fees: 0,
          executedAt: '2026-01-05T09:00:00Z',
        },
      ];
      // i1 stable aujourd'hui ; i2 (place fermée) a perdu 20 % à la séance précédente
      const quotes: FreshQuote[] = [
        quote(100, 100),
        { instrument: other, price: 80, prevClose: 100, quotedAt: lastClose },
      ];
      const r = await evaluateAlerts(quotes, {
        store,
        notifier: notifierReturning({ discord: 'sent' }),
        log: silentLogger,
        now: inSession,
      });
      expect(r.triggered).toBe(0);
    });
  });
});
