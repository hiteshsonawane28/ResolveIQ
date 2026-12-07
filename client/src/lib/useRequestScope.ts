import { useLayoutEffect, useMemo } from 'react'
import { createRequestScope } from './requestScope'

export type ViewLocation = { hash: string }

export function useRequestScope(route?: ViewLocation, session?: AbortSignal) {
  const requests = useMemo(
    () => createRequestScope(() => route === undefined || window.location.hash === route.hash, session),
    [route, session],
  )

  useLayoutEffect(() => {
    requests.activate()
    function onNavigation(event: HashChangeEvent) {
      if (new URL(event.newURL).hash !== route?.hash) requests.cancelAll()
    }
    if (route !== undefined) window.addEventListener('hashchange', onNavigation)
    return () => {
      if (route !== undefined) window.removeEventListener('hashchange', onNavigation)
      requests.deactivate()
    }
  }, [requests, route])

  return requests
}
