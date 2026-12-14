/**
 * Ukončení služby: přerušený běh claude se "zaparkuje", tj. jeho promise se nikdy nevyřeší.
 * Stav tak zůstane jako před během a po startu ho dispatcher naváže (inFlight) nebo zopakuje.
 */
const controller = new AbortController();
let parked = 0;

export const shutdownSignal = controller.signal;

export function shutdown() {
  controller.abort();
}

export function park(): Promise<never> {
  parked++;
  return new Promise<never>(() => undefined);
}

export function parkedCount() {
  return parked;
}
