"use client";

import Link from "next/link";
import { useEffect } from "react";
import { useRouter } from "next/navigation";

// A static export cannot redirect on the server, so the home page forwards in the browser.
export default function Home() {
  const router = useRouter();
  useEffect(() => { router.replace("/dashboard"); }, [router]);
  return <main style={{ padding: 32 }}><Link href="/dashboard">Continue to Zyva Connect</Link></main>;
}
