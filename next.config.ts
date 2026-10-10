import type { NextConfig } from "next";

// Standard security headers on every response. The important one is clickjacking protection: the manager has one-click
// buttons that change real Sleeper lineups, so no other site may load Fantis inside a frame (X-Frame-Options +
// CSP frame-ancestors). A full Content-Security-Policy isn't set — the app loads Sleeper/ESPN images and data from several
// hosts and uses inline styles, so a strict CSP needs its own careful pass.
const securityHeaders = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
  { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
];

const nextConfig: NextConfig = {
  // Hide the Next.js dev-mode badge (it sat over the manager drawer and buttons on small screens). Dev only.
  devIndicators: false,
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
