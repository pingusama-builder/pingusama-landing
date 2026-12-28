import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  images: { unoptimized: true },
  experimental: { serverActions: { bodySizeLimit: "4mb" } },
  async headers() {
    const headers = [
      { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
      { key: "Referrer-Policy", value: "no-referrer" },
      { key: "Cache-Control", value: "private, no-store" },
    ];
    return [
      { source: "/oauth/:path*", headers },
      { source: "/threadsave/:path*", headers },
      { source: "/admin/threadsave/:path*", headers },
      { source: "/admin/proposals/:path*", headers },
    ];
  },
  async rewrites() {
    return [
      { source: "/portrait/atlas", destination: "/portrait/atlas.html" },
      { source: "/portrait/vn", destination: "/portrait/vn.html" },
      { source: "/portrait/books", destination: "/portrait/books.html" },
      { source: "/portrait/tinker", destination: "/portrait/tinker.html" },
      { source: "/portrait/afterglow", destination: "/portrait/afterglow.html" },
    ];
  },
};

export default nextConfig;
