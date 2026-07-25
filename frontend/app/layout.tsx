import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import SearchBar from "@/components/SearchBar";
import NavBar from "@/components/NavBar";
import GeneralInfo from "@/components/GeneralInfo";
import { WebSocketProvider } from "@/context/WebSocketContext";
import LoginLogoutButton from "@/components/auth/LoginLogoutButton";
import { AuthProvider } from "@/context/AuthContext";
import { Analytics } from "@vercel/analytics/next";
import { SpeedInsights } from "@vercel/speed-insights/next";

const geistSans = Geist({
    variable: "--font-geist-sans",
    subsets: ["latin"],
});

const geistMono = Geist_Mono({
    variable: "--font-geist-mono",
    subsets: ["latin"],
});

export const metadata: Metadata = {
    title: "Stock Market — Real-Time Portfolio Tracker",
    description:
        "Track your stock portfolio with real-time prices, watchlists, and an AI market assistant. Built with Next.js, FastAPI, and Supabase.",
    openGraph: {
        title: "Stock Market — Real-Time Portfolio Tracker",
        description:
            "Track your stock portfolio with real-time prices, watchlists, and an AI market assistant.",
        images: ["/og-image.png"], // would need a dedicated OG image, ~1200x630px
    },
};

export default function RootLayout({
    children,
}: Readonly<{
    children: React.ReactNode;
}>) {
    return (
        <html lang="en" className="dark">
            <body
                className={`${geistSans.variable} ${geistMono.variable} antialiased`}
            >
                <WebSocketProvider>
                    <AuthProvider>
                        <header className="border-b sticky top-0 z-50 bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60">
                            <div className="container mx-auto flex items-center justify-between px-2 sm:px-6 py-3 sm:py-4 gap-2">
                                <h1 className="text-lg sm:text-xl font-bold truncate">
                                    Stock Market
                                </h1>
                                <div className="flex items-center gap-2 sm:gap-4 flex-shrink-0">
                                    <div className="hidden sm:block">
                                        <SearchBar />
                                    </div>
                                    <LoginLogoutButton />
                                </div>
                            </div>
                            <div className="container mx-auto px-2 sm:px-6 pb-3 sm:hidden">
                                <SearchBar />
                            </div>
                        </header>
                        <div className="container mx-auto grid grid-cols-1 lg:grid-cols-12  lg:gap-6 px-1 sm:px-6 py-4 sm:py-6 pb-20 lg:pb-6">
                            <aside className="sm:absolute lg:relative lg:block lg:col-span-2">
                                <NavBar />
                            </aside>
                            <main className="col-span-1 lg:col-span-6 xl:col-span-7 min-w-0">
                                {children}
                                <Analytics />
                                <SpeedInsights />
                            </main>
                            <aside className="lg:col-span-4 xl:col-span-3">
                                <GeneralInfo />
                            </aside>
                        </div>
                        <footer className="h-15"></footer>
                    </AuthProvider>
                </WebSocketProvider>
            </body>
        </html>
    );
}
