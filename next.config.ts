import type { NextConfig } from "next";

const securityHeaders = [
  // Prevent clickjacking / embedding the app in other sites' iframes.
  // (Razorpay's own checkout iframe is hosted by razorpay.com, unaffected.)
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'; object-src 'none'; base-uri 'self'" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // camera=(self): the /counter gate scanner calls getUserMedia on our own
  // origin. Third-party frames still get no camera.
  // payment: Razorpay Checkout's frames may use the browser Payment Request API.
  { key: "Permissions-Policy", value: 'camera=(self), microphone=(), geolocation=(), payment=(self "https://api.razorpay.com" "https://checkout.razorpay.com")' },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "upload.wikimedia.org" },
      { protocol: "https", hostname: "images.unsplash.com" },
      { protocol: "https", hostname: "image.tmdb.org" },
      { protocol: "https", hostname: "miro.medium.com" },
    ],
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: securityHeaders,
      },
    ];
  },
};

import { withSentryConfig } from '@sentry/nextjs';

export default withSentryConfig(nextConfig, {
  // For all available options, see:
  // https://github.com/getsentry/sentry-webpack-plugin#options

  // IMPORTANT: set SENTRY_ORG (and SENTRY_PROJECT if different) in your deploy
  // environment or .sentryclirc. With SENTRY_AUTH_TOKEN set in CI, sourcemap
  // uploads will FAIL against a placeholder org.
  org: process.env.SENTRY_ORG || "",
  project: process.env.SENTRY_PROJECT || "dhrub-talkies",

  // Only print logs for uploading source maps in CI
  silent: !process.env.CI,
  
  // For all available options, see:
  // https://docs.sentry.io/platforms/javascript/guides/nextjs/manual-setup/

  // Route browser requests to Sentry through a Next.js rewrite to circumvent ad-blockers.
  tunnelRoute: "/monitoring",

  // Use a sensible default for V8 sourcemaps
  sourcemaps: {
    disable: false,
  },
});
