import type { Metadata } from "next";
import { Geist } from "next/font/google";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: {
    default: "Roofm² | Roof Solar and Rainwater Estimator",
    template: "%s | Roofm²",
  },
  description:
    "Estimate rooftop solar production and rainwater potential using roof area, NASA POWER weather, and PySAM.",
  applicationName: "Roofm²",
  keywords: [
    "roof area calculator",
    "solar potential estimator",
    "rainwater harvesting calculator",
    "satellite roof measurement",
  ],
  robots: {
    index: true,
    follow: true,
  },
  icons: {
    icon: '/icon-192.png',
    apple: '/apple-touch-icon.png',
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
      </head>
      <body className={`${geistSans.variable} antialiased bg-gray-50 dark:bg-gray-900 text-gray-900 dark:text-gray-100 min-h-screen`}>
        {children}
      </body>
    </html>
  );
}
