import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  output: 'standalone',
  experimental: { authInterrupts: true },
  serverExternalPackages: ['@openai/codex', 'ws', 'postgres'],
};

export default nextConfig;
