export function log(scope: string, message: string, extra?: unknown) {
  const time = new Date().toISOString().slice(11, 19);
  const tail = extra === undefined ? '' : ` ${typeof extra === 'string' ? extra : JSON.stringify(extra)}`;
  console.log(`${time} [${scope}] ${message}${tail}`);
}

export function describe(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
