// Set this in the Vercel project after verifying ownership of the Render service.
const host = process.env.RESOLVEIQ_RENDER_HOST
if (!host || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.onrender\.com$/.test(host)) {
  throw new Error('Set RESOLVEIQ_RENDER_HOST to the verified Render hostname without a scheme or path.')
}

export const config = {
  installCommand: 'npm ci --include=dev',
  buildCommand: 'npm run build:vercel',
  outputDirectory: 'client/dist',
  rewrites: [{ source: '/api/:path*', destination: '/api' }],
  headers: [{ source: '/api/:path*', headers: [{ key: 'Cache-Control', value: 'private, no-store' }] }],
}
