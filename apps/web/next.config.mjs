import path from 'path';
import { fileURLToPath } from 'url';
import { withSentryConfig } from '@sentry/nextjs/config';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function buildSecurityHeaders() {
  const scriptSrc = ["'self'", "'unsafe-inline'"];
  if (process.env.NODE_ENV === 'development') {
    scriptSrc.push("'unsafe-eval'");
  }

  return [
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'X-Frame-Options', value: 'DENY' },
    { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
    { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
    { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()' },
    {
      key: 'Content-Security-Policy',
      value: [
        "default-src 'self'",
        `script-src ${scriptSrc.join(' ')}`,
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: https:",
        "font-src 'self' data: https:",
        "connect-src 'self' https: wss:",
        "frame-ancestors 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "object-src 'none'",
      ].join('; '),
    },
  ];
}

/** @type {import('next').NextConfig} */
export const nextConfig = {
  // Self-contained build: trace from the app root only. The Vercel build
  // container no longer materializes monorepo siblings (see vendor/neo-shared).
  outputFileTracingRoot: __dirname,
  outputFileTracingIncludes: {
    '/docs/r/*': ['./vendor/monorepo/docs/*.md'],
  },
  devIndicators: false,
  images: {
    formats: ['image/avif', 'image/webp'],
  },
  compiler: {
    removeConsole: process.env.NODE_ENV === 'production' ? { exclude: ['error', 'warn'] } : false,
  },
  headers() {
    return [
      {
        source: '/(.*)',
        headers: buildSecurityHeaders(),
      },
    ];
  },
  webpack(config) {
    config.resolve = config.resolve || {};
    config.resolve.alias = {
      ...(config.resolve.alias || {}),
      '@react-native-async-storage/async-storage': false,
      '@r3e-network/neo-os-services-shared': path.resolve(__dirname, 'vendor/neo-shared/src'),
    };
    return config;
  },
};

export default withSentryConfig(nextConfig, {
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  authToken: process.env.SENTRY_AUTH_TOKEN,
  // Disable the build plugin's own usage reports. Runtime monitoring is separate.
  telemetry: false,
  silent: true,
  _experimental: {
    vercelCronsMonitoring: true,
  },
});
