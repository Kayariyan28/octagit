import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "OctaGit — turn an issue into a pull request",
  description: "CLI agent that turns a GitHub issue description into a small, tested code change.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
