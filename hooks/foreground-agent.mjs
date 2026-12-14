// PreToolUse hook: v headless běhu zabije ukončení procesu subagenty na pozadí, proto se odmítají.
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (raw += chunk));
process.stdin.on('end', () => {
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    process.exit(0);
  }
  if (input?.tool_input?.run_in_background === true) {
    console.error('Subagenty na pozadí jsou v tomto běhu zakázané: proces skončí dřív, než doběhnou. Zavolej Agent znovu s run_in_background: false a počkej na výsledek.');
    process.exit(2);
  }
  process.exit(0);
});
