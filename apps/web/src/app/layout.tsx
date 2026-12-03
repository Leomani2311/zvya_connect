import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Zyva Connect — Healthcare relationship management",
  description: "Connect every enquiry. Grow every relationship.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>{children}</body></html>;
}
