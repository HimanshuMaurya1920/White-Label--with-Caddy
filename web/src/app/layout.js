import './globals.css';

export const metadata = {
  title: 'White-Label Demo',
  description: 'Multi-tenant custom-domain demo app',
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}

