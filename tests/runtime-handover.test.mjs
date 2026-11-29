import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('guarded handover refuses direct restart and waits for all canonical Sessions to be idle', async () => {
  const source = await readFile(new URL('../scripts/guarded-runtime-handover.mjs', import.meta.url), 'utf8');
  assert.match(source, /!values\.check && process\.env\.DSH_COMPANION_INDEPENDENT_HANDOVER !== '1'/);
  assert.match(source, /await verifyPayload\(config\.payload\)/);
  assert.match(source, /state\.instanceId !== config\.expectedInstanceId/);
  assert.match(source, /browser\.snapshot\(\)\.sessions\.some\(session => session\.running\)/);
  assert.match(source, /Date\.now\(\) - idleSince >= 20_000/);
  assert.match(source, /await activatePayload\(/);
  assert.doesNotMatch(source, /preflightRuntimeDataHome|compatibility gate/);
  assert.match(source, /await exchangeLaunchUrl\(await control\.bootstrapUrl\(\), control\.origin\)/);
  assert.doesNotMatch(source, /restores it if startup fails/);
  assert.match(source, /Current Session did not survive runtime replacement/);
  assert.doesNotMatch(source, /process\.kill|kill -9|console\.log\(.*(?:cookie|Token|launchUrl)/);
});
