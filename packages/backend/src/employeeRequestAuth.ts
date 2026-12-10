const mappedAccountIngestPaths = new Set([
  '/api/v1/pingan-health/runs/start',
  '/api/v1/pingan-health/runs/finish',
  '/api/v1/pingan-health/pages',
  '/api/v1/pingan-health/orders',
  '/api/v1/xinhua/identify',
  '/api/v1/xinhua/orders'
])

export function isEmployeeAuthExemptPath(url: string): boolean {
  return url === '/health' ||
    url === '/api/v1/login' ||
    url.startsWith('/ws') ||
    url.startsWith('/api/v1/admin') ||
    url.startsWith('/api/v1/order-attachments/') ||
    url.startsWith('/admin') ||
    url.startsWith('/ext') ||
    url.startsWith('/download') ||
    url.startsWith('/api/v1/departments') ||
    url.startsWith('/api/v1/hospitals') ||
    url.startsWith('/api/v1/doctors') ||
    url.startsWith('/api/v1/channels') ||
    url.startsWith('/api/v1/internal-products') ||
    url.startsWith('/api/v1/payment-channels') ||
    url.startsWith('/api/v1/escorts') ||
    url.startsWith('/api/v1/regions') ||
    url.startsWith('/api/v1/dim_cslb') ||
    url.startsWith('/m/') ||
    url.startsWith('/api/v1/escort-feedback') ||
    // Each PingAn collector resolves the employee from its own account mapping.
    url.startsWith('/api/v1/pingan/') ||
    mappedAccountIngestPaths.has(url.split('?', 1)[0])
}
