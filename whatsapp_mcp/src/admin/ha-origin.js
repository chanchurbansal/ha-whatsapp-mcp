export function httpsOrigin(value) {
  if (typeof value !== 'string' || !value.trim()) return ''
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && !url.username && !url.password &&
        url.pathname === '/' && !url.search && !url.hash) return url.origin
  } catch {
    // An unset or malformed URL leaves the origin field available for manual entry.
  }
  return ''
}

export function configuredHomeAssistantOrigin(frame) {
  if (frame.parent === frame || !frame.location.pathname.startsWith('/api/hassio_ingress/')) return ''
  try {
    if (frame.parent.location.origin !== frame.location.origin) return ''
    // Read only the URL already available to the signed-in Home Assistant frontend.
    const frontend = frame.parent.document.querySelector('home-assistant')
    return httpsOrigin(frontend?.hass?.config?.external_url)
  } catch {
    return ''
  }
}
