import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { compareClientVersion } from '../dist/client-version.js'

test('the built dashboard points at local assets', async () => {
  const html = await readFile(new URL('../web/dist/index.html', import.meta.url), 'utf8')
  assert.match(html, /assets\/[^"']+\.js/)
})

for (const [device, hub, expected] of [
  ['1.0.0+abcdef0', '1.0.0+abcdef0', 'current'],
  ['0.9.0', '1.0.0', 'update_required'],
  ['1.2.0', '1.1.0', 'ahead'],
  [null, '1.0.0', 'unknown']
]) {
  test('device ' + device + ' versus hub ' + hub, () => {
    const result = compareClientVersion(device, hub, () => null)
    assert.equal(result.update_status, expected)
  })
}
