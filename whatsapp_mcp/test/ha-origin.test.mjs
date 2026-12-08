import assert from 'node:assert/strict'
import test from 'node:test'
import { configuredHomeAssistantOrigin, httpsOrigin } from '../src/admin/ha-origin.js'

test('the app panel uses the configured external HTTPS origin instead of its local browser address', () => {
  const frame = {
    location: { origin: 'http://homeassistant.local:8123', pathname: '/api/hassio_ingress/test/' },
    parent: {
      location: { origin: 'http://homeassistant.local:8123' },
      document: {
        querySelector: () => ({ hass: { config: { external_url: 'https://ha.example.com:8443/' } } }),
      },
    },
  }
  assert.equal(configuredHomeAssistantOrigin(frame), 'https://ha.example.com:8443')
  frame.parent.location.origin = 'https://another.example'
  assert.equal(configuredHomeAssistantOrigin(frame), '')
  Object.defineProperty(frame.parent, 'location', {
    get() { throw new Error('Cross-origin frame access denied') },
  })
  assert.equal(configuredHomeAssistantOrigin(frame), '')
  frame.parent = frame
  assert.equal(configuredHomeAssistantOrigin(frame), '')
})

test('the HTTPS origin field rejects credentials, paths, and non-HTTPS URLs', () => {
  for (const invalid of [undefined, '', 'http://ha.example.com', 'https://user@ha.example.com',
    'https://ha.example.com/app', 'https://ha.example.com?x=1', 'https://ha.example.com#test']) {
    assert.equal(httpsOrigin(invalid), '')
  }
  assert.equal(httpsOrigin('https://ha.example.com/'), 'https://ha.example.com')
})
