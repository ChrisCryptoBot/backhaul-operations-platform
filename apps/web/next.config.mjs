/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // A production build can go to its own folder (NEXT_DIST_DIR=.next-prod) so checking it never disturbs the dev server's .next.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  // The Brokers page is the Customers page now (a broker is one kind of customer); old links and bookmarks still land on it, query and all.
  async redirects() {
    return [
      { source: "/brokers", destination: "/customers", permanent: true },
      { source: "/brokers/:path*", destination: "/customers/:path*", permanent: true }
    ];
  },
  // Prisma must not be bundled: webpack would pull the stub PrismaClient and throw
  // "@prisma/client did not initialize yet" at runtime. sharp (factoring packet pictures) loads native .node bindings, which webpack cannot bundle either.
  experimental: {
    serverComponentsExternalPackages: ["@prisma/client", "sharp", "web-push"],
    // A rate confirmation chosen on the Quote page travels as a server-action upload; the default cap is 1 MB. The desk takes files up to 4 MB (lib/attachments.ts UPLOAD_MAX_BYTES,
    // under the platform's 4.5 MB request limit), and this leaves room for the form around one.
    serverActions: { bodySizeLimit: "5mb" }
  }
};

export default nextConfig;
