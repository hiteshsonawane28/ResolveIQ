import { useEffect, useState } from 'react'
import { apiIsHealthy } from './lib/health'

export default function App() {
  const [status, setStatus] = useState('Checking connection…')
  useEffect(() => {
    const controller = new AbortController()
    apiIsHealthy(controller.signal)
      .then(ok => setStatus(ok ? 'Connected' : 'Unavailable'))
      .catch(() => { if (!controller.signal.aborted) setStatus('Unavailable') })
    return () => controller.abort()
  }, [])
  return <main><h1>ResolveIQ</h1><p role="status">API connection: {status}</p></main>
}
