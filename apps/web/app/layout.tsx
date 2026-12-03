import type { Metadata, Viewport } from 'next';
import './globals.css';

export const metadata: Metadata = { title: 'Carteira DePix', description: 'Carteira DePix não custodial na rede Liquid', manifest: '/manifest.webmanifest', icons: '/icon.svg' };
export const viewport: Viewport = { themeColor: '#0f5c4a', width: 'device-width', initialScale: 1 };

export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="pt-BR">
      <body>
        <main>{children}</main>
      </body>
    </html>
  );
}
