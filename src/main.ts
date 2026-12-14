import { guard, guardStart } from './update';

/**
 * Vstup bez modulů appky: crash guard proběhne i u verze, která spadne už při načtení app.ts.
 * Chyba importu končí nenulovým kódem, takže se start započítá do návratu. Pád vstupu a modulů update.ts guard nechytí.
 */
const [command, arg] = process.argv.slice(2);
if (command === 'run' && (await guard(guardStart))) process.exit(1);

const { commands } = await import('./app').catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
const handler = commands[command ?? ''];
if (!handler) {
  console.error(`Použití: coding-agent <${Object.keys(commands).join('|')}>`);
  process.exit(1);
}
await handler(arg).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
